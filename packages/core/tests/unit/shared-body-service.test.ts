import { expect, test } from 'bun:test';
import { brotliCompressSync, gzipSync, zstdCompressSync } from 'node:zlib';
import { BodySource, bodySourceFor } from '../../src/gateway/body-service';
import { snapshotBodyResources } from '../../src/gateway/body-resources';
import { captureBody } from '../../src/logger/body-capture';
import { createAttemptResponseObserver } from '../../src/worker/response/attempt-observation';
import { parseLogSse, parseLogText } from '../helpers/request-log';
import type { JsonValue, RequestLogBodyParser } from '../../src/gateway/request-log-contracts';

const parseLogJson: RequestLogBodyParser = async (body, consumer, content) => {
  const native = await body.json(consumer) as JsonValue;
  content.project('output', [{ mode: 'replace', part: { type: 'json', value: native } }], 'complete');
  return { native };
};
const context={requestId:'synthetic',routeId:'r',attemptId:'a',upstreamId:'u',status:200};
const encoder=new TextEncoder();
test('800 KiB and greater than 1 MiB JSON in a single wire chunk are observed completely',async()=>{
  for(const size of [800*1024,2*1024*1024]){
    const text=JSON.stringify({input:'x'.repeat(size),usage:{total_tokens:3}});const events:any[]=[];
    const observer=createAttemptResponseObserver('json',context,async event=>{events.push(event);});
    expect(await new Response(new Response(text).body!.pipeThrough(observer)).text()).toBe(text);await observer.completion;
    expect(events.filter(e=>e.phase==='incomplete')).toEqual([]);
    expect(events.find(e=>e.phase==='response')?.body.input.length).toBe(size);
  }
});
test('mandatory parsing, logging and observation share a decode and canonical parse',async()=>{
  for(const [coding,compress] of [['gzip',gzipSync],['zstd',zstdCompressSync],['br',brotliCompressSync]] as const){
    const original=JSON.stringify({input:'x'.repeat(800*1024),usage:{total_tokens:7}});const wire=new Uint8Array(compress(encoder.encode(original)));let saved:unknown;const errors:string[]=[];
    const before=snapshotBodyResources();
    const capture=captureBody(new Response(wire).body!,2*1024*1024,coding,parseLogJson,async value=>{saved=value;},reason=>errors.push(reason));
    const source=new BodySource(capture.body,4*1024*1024,coding);
    expect(source===bodySourceFor(capture.body)).toBe(true);
    const handle=source.handle();const mandatory=await handle.json({id:'rules',mandatory:true});const observed:any[]=[];
    const observer=createAttemptResponseObserver('json',context,async event=>{observed.push(event);},undefined,coding,'response','',undefined,{bodyHandle:handle,maxBytes:4*1024*1024});
    const output=source.take();
    expect(new Uint8Array(await new Response(new Response(output).body!.pipeThrough(observer)).arrayBuffer())).toEqual(wire);
    await Promise.all([capture.completion,observer.completion]);
    expect(observed.find(e=>e.phase==='response')?.body).toBe(mandatory);
    expect(saved).toBe(mandatory);expect(saved).toEqual(JSON.parse(original));expect(errors).toEqual([]);
    const after=snapshotBodyResources();expect(after.decompressions-before.decompressions).toBe(1);expect(after.jsonParses-before.jsonParses).toBe(1);
    source.dispose();expect(snapshotBodyResources().retainedBytes).toBe(before.retainedBytes);
  }
});
test('a cancelled consumer leaves mandatory and another optional consumer usable',async()=>{
  let controller!:ReadableStreamDefaultController<Uint8Array>;
  const before=snapshotBodyResources();const source=new BodySource(new ReadableStream({start(c){controller=c;}},{highWaterMark:0}),1024);const handle=source.handle();
  const abort=new AbortController();const optional=handle.json({id:'cancelled-log',mandatory:false,signal:abort.signal});const mandatory=handle.json({id:'rules',mandatory:true});
  abort.abort();controller.enqueue(encoder.encode('{"x":1}'));controller.close();
  await expect(optional).rejects.toMatchObject({code:'body_consumer_cancelled'});
  expect(await mandatory).toEqual({x:1});expect(await handle.json({id:'token',mandatory:false})).toBe(await mandatory);
  source.dispose();expect(snapshotBodyResources().retainedBytes).toBe(before.retainedBytes);
});
test('log max size disables only that consumer and the mandatory/observer views remain intact',async()=>{
  const text=JSON.stringify({x:'x'.repeat(800*1024)});const reasons:string[]=[];
  const capture=captureBody(new Response(text).body!,64,'',parseLogText,async()=>{throw Error('must not save');},reason=>reasons.push(reason));
  const source=new BodySource(capture.body,2*1024*1024);expect((await source.handle().json({id:'rules',mandatory:true}) as any).x.length).toBe(800*1024);
  await capture.completion;expect(reasons).toEqual(['size_limit']);expect((await source.json('legacy-mutable')).x.length).toBe(800*1024);source.dispose();
});
test('opaque no-demand representation remains unread until transport pulls',async()=>{
  let pulls=0;const source=new BodySource(new ReadableStream({pull(c){pulls++;c.enqueue(Uint8Array.of(255,0));c.close();}},{highWaterMark:0}),1024,'unknown');
  source.handle();expect(pulls).toBe(0);expect(new Uint8Array(await new Response(source.take()).arrayBuffer())).toEqual(Uint8Array.of(255,0));source.dispose();
});
test('streaming gzip and zstd SSE logging and observation share framing and decoding',async()=>{
  for(const [coding,compress] of [['gzip',gzipSync],['zstd',zstdCompressSync],['br',brotliCompressSync]] as const){
    const text='event: named\ndata: {"usage":{"total_tokens":1}}\n\ndata: [DONE]\n\n';const wire=new Uint8Array(compress(encoder.encode(text)));const before=snapshotBodyResources();let saved:unknown;const reasons:string[]=[];
    const capture=captureBody(new Response(wire).body!,1024,coding,parseLogSse,async value=>{saved=value;},reason=>reasons.push(reason));
    const owner=bodySourceFor(capture.body)!;const events:any[]=[];
    const observer=createAttemptResponseObserver('sse',context,async event=>{events.push(event);},undefined,coding,'response','',undefined,{bodyHandle:owner.handle(),maxBytes:1024});
    expect(new Uint8Array(await new Response(capture.body.pipeThrough(observer)).arrayBuffer())).toEqual(wire);
    await Promise.all([observer.completion,capture.completion]);
    expect(saved).toEqual([{event:'named',data:{usage:{total_tokens:1}}},{event:'message',data:'[DONE]'}]);expect(reasons).toEqual([]);
    expect(events.filter(e=>e.phase==='response')).toHaveLength(1);
    const after=snapshotBodyResources();expect(after.decompressions-before.decompressions).toBe(1);expect(after.sseParses-before.sseParses).toBe(1);expect(after.retainedBytes).toBe(before.retainedBytes);owner.dispose();
  }
});
test('SSE frame limit is per frame, with a cumulative stream much larger than that limit',async()=>{
  const frame=encoder.encode('data: {"x":"'+'x'.repeat(4096)+'"}\n\n');let emitted=0;let count=0;const before=snapshotBodyResources();
  const source=new BodySource(new ReadableStream<Uint8Array>({pull(c){if(emitted++<100)c.enqueue(frame);else c.close();}},{highWaterMark:0}),8192,'',undefined,{requestId:'r',attemptId:'a',direction:'response',stage:'upstream-response',version:0,contentType:'text/event-stream',contentEncoding:''});
  const observer=createAttemptResponseObserver('sse',context,async e=>{if(e.phase==='response')count++;},undefined,'','response','',undefined,{bodyHandle:source.handle(),maxBytes:8192});
  const bytes=await new Response((source.take() as ReadableStream<Uint8Array>).pipeThrough(observer)).arrayBuffer();await observer.completion;
  expect(bytes.byteLength).toBe(frame.byteLength*100);expect(count).toBe(100);source.dispose();expect(snapshotBodyResources().retainedBytes).toBe(before.retainedBytes);
});
test('an opaque request with a shared optional handle observes EOF without upgrading mandatory reads',async()=>{
  const before=snapshotBodyResources();const capture=captureBody(new Response('{"x":1}').body!,1024,'',parseLogText,async()=>{},()=>{});const owner=bodySourceFor(capture.body)!;const events:any[]=[];
  const observer=createAttemptResponseObserver('json',context,async e=>{events.push(e);},undefined,'','request','/test',undefined,{bodyHandle:owner.handle(),maxBytes:1024});
  expect(await new Response(capture.body.pipeThrough(observer)).text()).toBe('{"x":1}');await Promise.all([observer.completion,capture.completion]);
  expect(events.find(e=>e.phase==='request')?.body).toEqual({x:1});owner.dispose();expect(snapshotBodyResources().retainedBytes).toBe(before.retainedBytes);
});
test('central SSE full frames retain raw CR/LF bytes, control-only frames and EOF tails',async()=>{
  const {BodySSEFramer,bodyEventByteOffset}=await import('../../src/gateway/body-events');
  const first='\uFEFF: 注释\r\nid: 3\r\nretry: 007\r\n\r\n';
  const second='event: named\rdata: {"x":1}\r\r';
  const third='data: [DONE]\n\n';
  const raw=first+second+third+': tail';const frames:any[]=[];
  const parser=new BodySSEFramer(1024,event=>frames.push(event),true,()=>true);for(const byte of encoder.encode(raw))parser.feed(Uint8Array.of(byte));parser.finish(true);
  expect(frames.map(frame=>frame.raw).join('')).toBe(raw);expect(frames[0].hasData).toBe(false);expect(frames[0].retry).toBe('007');expect(frames[1].json).toEqual({x:1});expect(frames.at(-1).hasData).toBe(false);expect(frames.at(-1).truncated).toBe(true);
  expect(frames.map(bodyEventByteOffset)).toEqual([Buffer.byteLength(first),Buffer.byteLength(first+second),Buffer.byteLength(first+second+third),undefined]);
});
test('a shared SSE observer cannot prove byte offsets after a wire gap',async()=>{
  const {BodyEventSession,bodyEventByteOffset}=await import('../../src/gateway/body-events');
  const session=new BodyEventSession('',1024,undefined,undefined,true);
  const signal=new AbortController();
  session.events({id:'departing',signal:signal.signal});
  signal.abort();
  session.push(encoder.encode(': missed bytes\n\n'));
  const events=session.events({id:'arriving'})[Symbol.asyncIterator]();
  session.push(encoder.encode('data: {"x":1}\n\n'));
  session.end();
  try {
    const frame=await events.next();
    if(frame.done)throw new Error('missing SSE frame after resubscription');
    expect(frame.value.json).toEqual({x:1});
    expect(bodyEventByteOffset(frame.value)).toBeUndefined();
    expect((await events.next()).done).toBe(true);
  } finally { await events.return?.();await session.completion; }
});
test('explicit SSE log parsing shares streaming decode even without a media type',async()=>{
  const before=snapshotBodyResources();const text='event: named\ndata: {"x":1}\n\ndata: [DONE]\n\n';const wire=new Uint8Array(gzipSync(encoder.encode(text)));let saved:unknown;
  const capture=captureBody(new Response(wire).body!,1024,'gzip',parseLogSse,async value=>{saved=value;},()=>{});const owner=bodySourceFor(capture.body)!;
  const observer=createAttemptResponseObserver('sse',context,async()=>{},undefined,'gzip','response','',undefined,{bodyHandle:owner.handle(),maxBytes:1024});
  expect(new Uint8Array(await new Response(capture.body.pipeThrough(observer)).arrayBuffer())).toEqual(wire);await Promise.all([observer.completion,capture.completion]);
  expect(saved).toEqual([{event:'named',data:{x:1}},{event:'message',data:'[DONE]'}]);expect(snapshotBodyResources().decompressions-before.decompressions).toBe(1);expect(snapshotBodyResources().jsonParses-before.jsonParses).toBe(2);owner.dispose();expect(snapshotBodyResources().retainedBytes).toBe(before.retainedBytes);
});
test('shared optional response limit never truncates the wire or fails another log consumer',async()=>{
  const before=snapshotBodyResources();const text=JSON.stringify({x:'x'.repeat(2048)});let saved:unknown;
  const source=new BodySource(new Response(text).body!,1024,'',undefined,{requestId:'r',attemptId:'a',direction:'response',stage:'upstream-response',version:0,contentType:'application/json',contentEncoding:''});
  const wire=source.take() as ReadableStream<Uint8Array>;const capture=captureBody(wire,4096,'',parseLogText,async value=>{saved=value;},()=>{});const events:any[]=[];
  const observer=createAttemptResponseObserver('json',context,async e=>{events.push(e);},undefined,'','response','',undefined,{maxBytes:1024,bodyHandle:source.handle()});
  expect(await new Response(capture.body.pipeThrough(observer)).text()).toBe(text);await Promise.all([capture.completion,observer.completion]);
  expect(saved).toBe(text);expect(events.filter(e=>e.phase==='incomplete').map(e=>e.reason)).toEqual(['buffer-limit']);source.dispose();expect(snapshotBodyResources().retainedBytes).toBe(before.retainedBytes);
});
test('different JSON parser and log-save limits share compressed decoding without cross-consumer failure',async()=>{
  const before=snapshotBodyResources();const text=JSON.stringify({x:'x'.repeat(2048)});const wire=new Uint8Array(gzipSync(encoder.encode(text)));let saved:unknown;
  const source=new BodySource(new Response(wire).body!,1024,'gzip',undefined,{requestId:'r',attemptId:'a',direction:'response',stage:'upstream-response',version:0,contentType:'application/json',contentEncoding:'gzip'});
  const capture=captureBody(source.take() as ReadableStream<Uint8Array>,4096,'gzip',parseLogText,async value=>{saved=value;},()=>{});const events:any[]=[];
  const observer=createAttemptResponseObserver('json',context,async e=>{events.push(e);},undefined,'gzip','response','',undefined,{maxBytes:1024,bodyHandle:source.handle()});
  expect(new Uint8Array(await new Response(capture.body.pipeThrough(observer)).arrayBuffer())).toEqual(wire);await Promise.all([capture.completion,observer.completion]);
  expect(saved).toBe(text);expect(events.filter(e=>e.phase==='incomplete').map(e=>e.reason)).toEqual(['buffer-limit']);expect(snapshotBodyResources().decompressions-before.decompressions).toBe(1);source.dispose();expect(snapshotBodyResources().retainedBytes).toBe(before.retainedBytes);
});
test('readonly JSON freezing does not add an implicit nesting limit',async()=>{
  const text='['.repeat(5000)+'0'+']'.repeat(5000);const source=new BodySource(new Response(text).body!,64*1024);
  let value:any=await source.handle().json({id:'mandatory',mandatory:true});for(let i=0;i<5000;i++){expect(Object.isFrozen(value)).toBe(true);value=value[0];}expect(value).toBe(0);source.dispose();
});
test('mandatory SSE events, token observation and logging share one decoder and parsed frame',async()=>{
  const before=snapshotBodyResources();const text='data: {"x":1}\n\ndata: [DONE]\n\n';const wire=new Uint8Array(gzipSync(encoder.encode(text)));let saved:unknown;
  const capture=captureBody(new Response(wire).body!,1024,'gzip',parseLogSse,async value=>{saved=value;},()=>{});const source=bodySourceFor(capture.body)!;const required:any[]=[];const observed:any[]=[];
  const mandatory=(async()=>{for await(const event of source.handle().events({id:'rules',mandatory:true}))if(event.json)required.push(event.json);})();
  const observer=createAttemptResponseObserver('sse',context,async event=>{if(event.phase==='response')observed.push(event.body);},undefined,'gzip','response','',undefined,{bodyHandle:source.handle(),maxBytes:1024});
  expect(new Uint8Array(await new Response(capture.body.pipeThrough(observer)).arrayBuffer())).toEqual(wire);await Promise.all([mandatory,capture.completion,observer.completion]);
  expect(observed[0]).toBe(required[0]);expect((saved as any[])[0].data).toBe(required[0]);expect(snapshotBodyResources().decompressions-before.decompressions).toBe(1);expect(snapshotBodyResources().sseParses-before.sseParses).toBe(1);
  source.dispose();expect(snapshotBodyResources().retainedBytes).toBe(before.retainedBytes);expect(snapshotBodyResources().activeDecoders).toBe(before.activeDecoders);
});

test.each([true,false])('SSE frame and normal EOF times precede a delayed optional observer (shared=%s)',async shared=>{
  let controller!:ReadableStreamDefaultController<Uint8Array>;
  const stream=new ReadableStream<Uint8Array>({start(value){controller=value;}},{highWaterMark:0});
  const source=shared?new BodySource(stream,1024):undefined;
  const events:any[]=[];let release!:()=>void;let entered!:()=>void;
  const gate=new Promise<void>(resolve=>{release=resolve;});const started=new Promise<void>(resolve=>{entered=resolve;});
  const observer=createAttemptResponseObserver('sse',context,async event=>{events.push(event);if(events.length===1){entered();await gate;}},undefined,'','response','',undefined,{bodyHandle:source?.handle(),maxBytes:1024});
  const output=new Response(((source?.take()??stream) as ReadableStream<Uint8Array>).pipeThrough(observer)).text();
  controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"a"}}]}\n\n'));await started;
  controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"b"}}]}\n\n'));controller.close();await output;
  await new Promise(resolve=>setTimeout(resolve,30));const releasedAt=performance.now();release();await observer.completion;
  expect(events).toHaveLength(2);
  expect(events[1].observedAtMonotonicMs).toBeLessThan(releasedAt-10);
  expect(observer.endedAtMonotonicMs).toBeLessThan(releasedAt-10);
  expect(events[1].observedAtMonotonicMs).toBeGreaterThanOrEqual(events[0].observedAtMonotonicMs);
  source?.dispose();
});


test('buffered SSE replay cannot invent live first-output timestamps',async()=>{
  const source=new BodySource(new Response('data: {"x":1}\n\n').body!,1024);
  await source.buffer('mandatory');
  const events=[];for await(const event of source.handle().events({id:'replay',mandatory:false}))events.push(event);
  expect(events).toHaveLength(1);expect(events[0]!.observedAtMonotonicMs).toBeUndefined();source.dispose();
});
test('a cleanup after wire EOF neither cancels retained bytes nor truncates a draining observer',async()=>{
  const before=snapshotBodyResources();
  const buffered=new BodySource(new Response('{"x":1}').body!,1024);
  const release=buffered.retain(1024,error=>{throw error;});
  expect(await new Response(buffered.take()).text()).toBe('{"x":1}');
  await buffered.cancelReading('attempt cleanup');
  expect(await buffered.handle().json({id:'log',mandatory:false})).toEqual({x:1});
  release();buffered.dispose();

  let controller!:ReadableStreamDefaultController<Uint8Array>;
  const streamed=new BodySource(new ReadableStream<Uint8Array>({start(value){controller=value;}},{highWaterMark:0}),1024,'',undefined,
    {requestId:'r',attemptId:'a',direction:'response',stage:'client-response',version:0,contentType:'text/event-stream',contentEncoding:''});
  const wire=streamed.take();
  const frames:string[]=[];let unblock!:()=>void;const paused=new Promise<void>(resolve=>{unblock=resolve;});
  const draining=(async()=>{for await(const event of streamed.handle(streamed.identity,true).events({id:'log',mandatory:false})){
    frames.push(event.data);if(frames.length===1)await paused;
  }})();
  controller.enqueue(encoder.encode('data: first\n\n'));controller.enqueue(encoder.encode('data: second\n\n'));controller.close();
  expect(await new Response(wire).text()).toBe('data: first\n\ndata: second\n\n');
  await streamed.cancelReading('attempt cleanup');
  unblock();await draining;
  expect(frames).toEqual(['first','second']);
  streamed.dispose();expect(snapshotBodyResources().retainedBytes).toBe(before.retainedBytes);
});
