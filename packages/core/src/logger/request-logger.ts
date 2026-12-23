import { messageForLog, urlForLog } from './log-url';
import { DEFAULT_BODY_LOG_MAX_BYTES } from '@jeffusion/bungee-types';
import type { ProcessingStep } from './access-log-writer';
import type { AccessLogEntry } from './access-log-writer';
import type { BodyStorageManager } from './body-storage';
import type { HeaderStorageManager } from './header-storage';
import type { RawResponseError } from '../plugin-control/contracts';
import type { RequestLogBodyContext, RequestLogBodyHandler, RequestLogFactWriter, ContentView, LogObservationBinding, LogRequestMetadata, LogExecutionCause } from '../gateway/request-log-contracts';
import { getTrustedDataIdentity, INTERNAL_TRANSPORT_ORIGINAL_URL_HEADER } from '../config-worker/private-transport';
import { CanonicalContentCapture } from './content-capture';
import { WebSocketBodyCapture } from './websocket-body-capture';
import type { WebSocketMessageView } from '../gateway/websocket-contracts';
import type { TransportOutcome, TransportType } from './transport-outcome';
import { captureBody, trackBodyLogTask, type BodyCapture, type BodyCaptureOptions } from './body-capture';

type BodyType = 'request' | 'response' | 'original-request';

export const requestLogNow = (): number => performance.timeOrigin + performance.now();
type RequestPhase = { step: string; startedAt: number };

function headersForLog(headers: Record<string, string>): Record<string, string> {
  const captured = { ...headers };
  for (const [key, value] of Object.entries(captured)) {
    switch (key.toLowerCase()) {
      case INTERNAL_TRANSPORT_ORIGINAL_URL_HEADER:
        delete captured[key];
        break;
      case 'referer':
      case 'location':
      case 'content-location':
      case 'refresh':
        captured[key] = urlForLog(value);
        break;
      case 'link':
        captured[key] = value.replace(/<[^>]*/g, urlForLog);
        break;
    }
  }
  return captured;
}

function diagnosticMessage(error?: RawResponseError): string | undefined {
  if (!error) return undefined;
  const kind = [error.code, error.type].filter(Boolean).join(' / ');
  return `[${error.source}] ${kind ? `${kind}: ` : ''}${error.message}`;
}

export type RequestLoggerDependencies = {
  /** Exact local process UUID:boot_nonce, injected by the host. */
  readonly ownerId?: string;
  /** Host restriction overrides configured body capture and explicit body setters. */
  readonly captureBody?: boolean;
  readonly bodyParser?: (context: RequestLogBodyContext) => RequestLogBodyHandler | null | undefined;
  readonly accessLogWriter?: Pick<RequestLogFactWriter, 'beginRequest' | 'bindObservation' | 'writeSemantic' | 'patchTransport' | 'patchContent' | 'patchMetadata' | 'endOwner'>
    & { writeAttempt(entry: AccessLogEntry): void };
  /** The production worker adapter confirms local admission; other sinks may await storage. */
  readonly fileLogWriter?: { write(entry:AccessLogEntry & { recordKind: 'attempt' }):boolean|void|Promise<boolean|void> };
  readonly bodyStorage?: Pick<BodyStorageManager, 'save'> & Partial<Pick<BodyStorageManager, 'getConfig' | 'saveStream'>>;
  readonly headerStorage?: Pick<HeaderStorageManager, 'save'>;
};

export interface FailoverAttemptOptions {
  accessId?: string;
  operationId?: string;
  executionRequired?: boolean;
  transportType?: TransportType;
  isFailoverAttempt?: boolean;   // 是否是故障转移尝试
  parentRequestId?: string;      // 父请求 ID
  attemptNumber?: number;        // 尝试序号
  attemptUpstream?: string;      // 尝试的上游地址
  requestType?: 'final' | 'retry' | 'recovery';  // 请求类型分类
}

export interface RequestLogCompletionOptions {
  routePath?: string;
  upstream?: string;
  transformer?: string;
  authSuccess?: boolean;
  authLevel?: string;
  errorMessage?: string;
  protocolOutcome?: 'completed' | 'failed' | 'incomplete' | 'cancelled';
  protocolCode?: string;
  transportOutcome?: TransportOutcome;
  transportCode?: string;
  success?: boolean;
  protocolError?: RawResponseError;
}

/**
 * 请求日志记录器
 *
 * 用于在请求处理过程中收集日志信息：
 * - 请求基本信息（method, path, status, duration）
 * - 业务信息（route, upstream, transformer）
 * - 处理步骤（path rewrite, body transformation, auth）
 * - 错误信息
 * - 请求/响应体（可选）
 *
 * 使用方式：
 * ```typescript
 * const reqLogger = new RequestLogger(req, undefined, logging);
 * reqLogger.setRequestBody(requestBody);
 * reqLogger.addStep('auth', { success: true });
 * reqLogger.addStep('transformer', { name: 'openai-to-anthropic' });
 * reqLogger.setResponseBody(responseBody);
 * reqLogger.recordUpstreamResponse(response.status);
 * await reqLogger.complete(response.status, { routePath, upstream, transformer });
 * ```
 */
export class RequestLogger {
  private requestId: string;
  private startTime: number;
  private readonly wallStartTime: number;
  private method: string;
  private transportType: TransportType;
  private readonly linkage: { readonly recordKind: 'attempt'; readonly accessId: string; readonly operationId?: string };
  private readonly executionRequired: boolean;
  private executionStarted = false;
  private upstreamHttpStatus: number | null = null;
  private executionCause?: LogExecutionCause;
  private executionEnded = false;
  private attemptRevision = 0;

  recordUpstreamResponse(status: number): void {
    if (this.transportType === 'http' || (this.transportType === 'websocket' && status >= 400)) this.upstreamHttpStatus = status;
  }

  getUpstreamResponse(): { attemptId: string; httpStatus: number } | undefined {
    return this.upstreamHttpStatus === null ? undefined : { attemptId: this.requestId, httpStatus: this.upstreamHttpStatus };
  }

  recordExecutionCause(cause: LogExecutionCause): void {
    if (this.executionEnded) return;
    this.executionCause ??= cause;
  }

  getExecutionCause(): LogExecutionCause | undefined {
    return this.executionCause;
  }

  recordRequestAbort(signal: AbortSignal): void {
    if (!signal.aborted) return;
    this.recordExecutionCause(signal.reason instanceof DOMException && signal.reason.name === 'TimeoutError'
      ? { kind: 'timeout', code: 'request_timeout' }
      : { kind: 'cancelled', source: 'unknown', code: 'request_aborted' });
  }
  private websocketCapture?: WebSocketBodyCapture;
  private websocketCaptureFinished = false;
  private originalWebSocketCapture?: Promise<void>;
  private websocketProtocol?: RequestLogCompletionOptions['protocolOutcome'];
  private websocketProtocolCode?: string;

  private path: string;
  private transformedPath: string | null = null;  // 转换后的路径（经过 pathRewrite）
  private steps: ProcessingStep[] = [];
  private requestBody: any = null;
  private responseBody: any = null;
  private requestHeaders: Record<string, string> | null = null;
  private responseHeaders: Record<string, string> | null = null;
  private originalRequestHeaders: Record<string, string> | null = null;
  private originalRequestBody: any = null;
  // 故障转移相关字段
  private isFailoverAttempt: boolean = false;
  private parentRequestId: string | null = null;
  private attemptNumber: number | null = null;
  private attemptUpstream: string | null = null;
  private requestType: 'final' | 'retry' | 'recovery' = 'final';
  private rootPersisted = false;
  private completed = false;
  private completionPromise: Promise<void> | null = null;
  private completionEndedAt?: number;
  private fileLogEntry: (AccessLogEntry & { recordKind: 'attempt' }) | null = null;
  private fileLogWritten = false;
  private protocolError?: RawResponseError;
  private protocolOutcomeErrorMessage?: string;
  private explicitErrorMessage?: string;
  private observedProtocol?: Pick<RequestLogCompletionOptions, 'protocolOutcome' | 'protocolCode'>;
  private attemptProtocolObservation = false;
  private attemptProtocol?: Pick<RequestLogCompletionOptions, 'protocolOutcome' | 'protocolCode'>;
  private attemptProtocolKind?: 'terminal' | 'protocol_error' | 'http_error';

  useAttemptProtocolObservation(): void { this.attemptProtocolObservation = true; }

  recordAttemptProtocol(outcome: NonNullable<RequestLogCompletionOptions['protocolOutcome']>, code?: string,
    kind?: 'terminal' | 'protocol_error' | 'http_error'): void {
    if (this.attemptProtocol) {
      if (this.attemptProtocolKind === 'protocol_error') return;
      if (kind !== 'protocol_error') {
        if (this.attemptProtocol.protocolOutcome === 'failed' && outcome !== 'failed') return;
        if (!(outcome === 'failed' && this.attemptProtocol.protocolOutcome !== 'failed')) {
          const priority = { terminal: 1, http_error: 2, protocol_error: 3 };
          if ((kind ? priority[kind] : 0) <= (this.attemptProtocolKind ? priority[this.attemptProtocolKind] : 0)) return;
        }
      }
    }
    this.attemptProtocolKind = kind;
    this.attemptProtocol = { protocolOutcome: outcome, protocolCode: code };
    if (this.attemptEntry) this.writeAttempt({ ...this.attemptEntry, ...this.attemptProtocol });
    if (this.fileLogEntry && !this.fileLogWritten) Object.assign(this.fileLogEntry, this.attemptProtocol);
  }
  private attemptEntry?: AccessLogEntry;
  private transportOutcome: TransportOutcome = 'unknown';
  private transportCode?: string;
  private transportStarted = false;
  private clientTransportObserved = false;
  private deferTransportFileLog = false;
  private fileLogWritePromise: Promise<void> | null = null;
  private readonly bodyCaptures = new Map<BodyType, BodyCapture>();
  private readonly capturedTypes = new Set<BodyType>();
  private readonly capturedIds = new Map<BodyType, string>();
  private readonly canonicalContent = new Map<BodyType, Partial<ContentView>>();
  private readonly nativeJson = new Set<BodyType>();
  private readonly captureVersions = new Map<BodyType, number>();
  private readonly inheritedBodyCompletions = new Set<Promise<void>>();
  private fileLogTask?: Promise<void>;
  private fileLogReady?: Promise<void>;
  private readonly dependencies: RequestLoggerDependencies;
  private readonly observationBinding?: LogObservationBinding;
  private metadata?: LogRequestMetadata;
  private inheritedOriginalBody = false;
  private phase?: RequestPhase;
  private ownsRequestSteps = false;
  private preparationPhase?: RequestPhase;

  configureExecutionTransport(type: TransportType): void {
    this.transportType = type;
    if (type === 'websocket') {
      this.method = 'WS';
      this.requestHeaders = null;
      this.responseHeaders = null;
      this.requestBody = null;
      this.responseBody = null;
    }
  }

  beginExecution(type: TransportType): void {
    this.configureExecutionTransport(type);
    this.executionStarted = true;
  }

  recordWebSocketProtocol(outcome: NonNullable<RequestLogCompletionOptions['protocolOutcome']>, code?: string): void {
    if (this.websocketProtocol) return;
    this.websocketProtocol = outcome;
    this.websocketProtocolCode = code;
    this.updateProtocolOutcome(outcome, outcome === 'completed', code);
  }

  captureOriginalWebSocket(message: WebSocketMessageView, maxBytes: number): void {
    const storage = this.dependencies.bodyStorage;
    if (this.originalWebSocketCapture || !storage?.saveStream || this.dependencies.captureBody === false) return;
    const capture = new WebSocketBodyCapture(message, maxBytes, 'single-wire-frame');
    capture.attach(`${this.requestId}-original`, { saveStream: storage.saveStream.bind(storage) });
    this.originalWebSocketCapture = capture.finish().then(({ input }) => {
      if (input.nativeRef?.state === 'available') this.recordCapturedId('original-request', input.nativeRef.ref);
    }).catch(() => undefined);
    this.inheritedBodyCompletions.add(this.originalWebSocketCapture);
  }

  observeWebSocketMessage(direction: 'client' | 'upstream', message: WebSocketMessageView, maxBytes: number): void {
    const storage = this.dependencies.bodyStorage;
    if (!storage?.saveStream || this.dependencies.captureBody === false || this.websocketCaptureFinished) return;
    if (!this.websocketCapture && direction === 'client') {
      this.websocketCapture = new WebSocketBodyCapture(message, maxBytes, 'single-wire-frame');
      this.websocketCapture.attach(`${this.requestId}-wire`, { saveStream: storage.saveStream.bind(storage) });
    } else this.websocketCapture?.append(direction === 'client' ? 'input' : 'output', message);
  }

  private finishWebSocketCapture(): void {
    if (!this.websocketCapture || this.websocketCaptureFinished) return;
    this.websocketCaptureFinished = true;
    const completion = this.websocketCapture.finish().then(({ input, output }) => {
      if (input.nativeRef?.state === 'available') this.recordCapturedId('request', input.nativeRef.ref);
      if (output.nativeRef?.state === 'available') this.recordCapturedId('response', output.nativeRef.ref);
    }).catch(() => undefined);
    this.inheritedBodyCompletions.add(completion);
  }

  startRequestPreparation(): RequestPhase {
    if (this.preparationPhase) return this.preparationPhase;
    this.ownsRequestSteps = true;
    return this.preparationPhase = this.phase = { step: 'request_preparation', startedAt: this.startTime };
  }

  startPhase(step: string, startedAt = requestLogNow()): RequestPhase {
    this.endPhase(this.phase, startedAt);
    return this.phase = { step, startedAt };
  }

  transitionPhase(phase: RequestPhase | undefined, step: string): RequestPhase | undefined {
    if (!phase || phase !== this.phase) return;
    return this.startPhase(step);
  }

  endPhase(phase = this.phase, endedAt = requestLogNow(), detail?: unknown): void {
    if (!phase || phase !== this.phase) return;
    this.phase = undefined;
    this.appendSteps([{
      step: phase.step,
      timestamp: this.toWallTimestamp(endedAt),
      duration: Math.max(0, endedAt - phase.startedAt),
      ...(detail === undefined ? {} : { detail: JSON.parse(JSON.stringify(detail)) }),
    }]);
  }

  private toWallTimestamp(monotonicEpochMs: number): number {
    // Anchor the timeline once; later wall-clock corrections must not change durations.
    return this.wallStartTime + (monotonicEpochMs - this.startTime);
  }

  private appendSteps(steps: ProcessingStep[]): void {
    this.steps.push(...steps);
    if (this.completed && this.attemptEntry) this.writeAttempt({ ...this.attemptEntry, processingSteps: this.steps });
    if (this.ownsRequestSteps) this.publishMetadata({ processingSteps: this.steps });
  }

  constructor(
    req: Request,
    failoverOptions: FailoverAttemptOptions | undefined,
    dependencies: RequestLoggerDependencies | null,
  ) {
    this.dependencies = dependencies ?? { captureBody: false };
    if (this.dependencies.captureBody === false && this.dependencies.bodyStorage) {
      this.dependencies = { ...this.dependencies, bodyStorage: undefined };
    }
    this.requestId = crypto.randomUUID();
    this.startTime = requestLogNow();
    this.wallStartTime = Date.now();
    this.phase = { step: 'forward_preparation', startedAt: this.startTime };
    const url = new URL(req.url);
    this.method = req.method;
    this.transportType = failoverOptions?.transportType ?? 'http';
    this.linkage = { recordKind: 'attempt', accessId: failoverOptions?.accessId ?? getTrustedDataIdentity(req)?.requestId ?? this.requestId,
      operationId: failoverOptions?.operationId };
    this.executionRequired = failoverOptions?.executionRequired === true;
    const identity = getTrustedDataIdentity(req);
    if (identity?.requestLog && identity.requestLog.observationOwnerId === this.dependencies.ownerId
      && identity.requestId === (this.linkage.operationId ?? this.linkage.accessId)) {
      this.observationBinding = { requestId: identity.requestId, ...identity.requestLog };
    }
    this.path = url.pathname;

    // 设置故障转移相关参数
    if (failoverOptions) {
      this.isFailoverAttempt = failoverOptions.isFailoverAttempt || false;
      this.parentRequestId = failoverOptions.parentRequestId || null;
      this.attemptNumber = failoverOptions.attemptNumber || null;
      this.attemptUpstream = failoverOptions.attemptUpstream ? urlForLog(failoverOptions.attemptUpstream) : null;
      this.requestType = failoverOptions.requestType || 'final';
    }
  }

  /**
   * 添加处理步骤（无耗时信息）
   * @param step 步骤名称，如：'auth', 'path_rewrite', 'transformer', 'body_add'
   * @param detail 步骤详情
   */
  addStep(step: string, detail?: any) {
    const entry = {
      step,
      detail: detail === undefined ? undefined : JSON.parse(JSON.stringify(detail)),
      timestamp: this.toWallTimestamp(requestLogNow()),
    };
    this.appendSteps([entry]);
  }

  /** Record the actual representation independently of parsing, rewriting and plugin observers. */
  observeBody(body: BodyInit | null, type: BodyType, headers: Headers,
    config?: { enabled: boolean; max_size?: number }, signal?: AbortSignal, status = 200, bodyOptions:BodyCaptureOptions = {}): BodyInit | null {
    if (this.transportType === 'websocket') return body;
    const storage = this.dependencies.bodyStorage;
    if (this.capturedTypes.has(type)) return body;
    if (!config?.enabled || !storage || body === null) {
      this.unavailableContent(type, body === null ? undefined : 'capture_disabled');
      return body;
    }
    const stage = type === 'response' ? 'client-response' : type === 'request' ? 'outbound-request' : 'original-request';
    const contentType = headers.get('content-type') ?? '';
    const contentEncoding = headers.get('content-encoding') ?? '';
    let parse: RequestLogBodyHandler | null | undefined;
    try {
      parse = this.dependencies.bodyParser?.(Object.freeze({
        method: this.method, path: this.path, transportType: this.transportType, stage, contentType,
      }));
    } catch {
      this.addStep('body_logging_incomplete', { direction: type, reason: 'parser_selection_failed', observer_incomplete: true });
    }
    if (!parse) { this.unavailableContent(type, 'unsupported_representation'); return body; }
    if (typeof parse === 'function' || parse.format !== 'text') this.nativeJson.add(type);
    // Preserve the existing larger diagnostic default; configured save limits remain independent.
    const isError = type === 'response' && status >= 400;
    const configuredMaxBytes = config.max_size ?? storage.getConfig?.().maxSize ?? DEFAULT_BODY_LOG_MAX_BYTES;
    const maxBytes = isError ? Math.max(configuredMaxBytes, 5 * 1024 * 1024) : configuredMaxBytes;
    if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) return body;
    this.capturedTypes.add(type);
    const version = this.captureVersions.get(type) ?? 0;
    try {
      const source = body instanceof ReadableStream ? body : new Response(body).body!;
      const storageId = version ? `${this.requestId}-${version}` : this.requestId;
      const direction = type === 'original-request' ? 'input' : 'output';
      const content = type !== 'request' && storage.saveStream ? new CanonicalContentCapture(direction, maxBytes) : undefined;
      content?.attach(`${storageId}-${type}`, { saveStream: storage.saveStream!.bind(storage) });
      const attach = (id: string) => {
        if ((this.captureVersions.get(type) ?? 0) === version) this.recordCapturedId(type, id);
      };
      let incompleteReason: string | undefined;
      let nativeStorageFailed = false;
      let nativeUnavailableReason: string | undefined;
      const capture = captureBody(source, maxBytes, contentEncoding, parse, async value => {
        const serialized = typeof value === 'string' ? value : JSON.stringify(value);
        if (Buffer.byteLength(serialized) > maxBytes) {
          this.addStep('body_logging_incomplete', { direction: type, reason: 'size_limit', observer_incomplete: true });
          return;
        }
        let id: string | null;
        try { id = await storage.save(storageId, value, type, isError); }
        catch {
          nativeStorageFailed = true;
          this.addStep('body_logging_incomplete', { direction: type, reason: 'storage_failed', observer_incomplete: true });
          return;
        }
        if (id) attach(id);
        else this.addStep('body_logging_incomplete', { direction: type, reason: 'storage_failed', observer_incomplete: true });
      }, reason => {
        const captureReason = nativeStorageFailed ? 'storage_failed' : reason;
        incompleteReason = captureReason;
        this.addStep('body_logging_incomplete', { direction: type, reason: captureReason, observer_incomplete: true });
      }, signal, {
        ...bodyOptions,
        content,
        nativeUnavailable: reason => {
          nativeUnavailableReason ??= reason;
          this.addStep('body_logging_incomplete', { direction: type, reason, observer_incomplete: true });
        },
        identity: bodyOptions.identity ?? {
          requestId: this.requestId, attemptId: this.requestId, direction: type === 'response' ? 'response' : 'request',
          stage, version, contentType, contentEncoding,
        },
      }, storage.saveStream && (async (chunks, completed, captureSignal, format) => {
        const id = await storage.saveStream!(storageId, chunks, type, maxBytes, completed, captureSignal, format);
        if (!id && !captureSignal.aborted) throw new Error('body_log_storage_failed');
        if (id && !captureSignal.aborted) attach(id);
      }));
      this.bodyCaptures.set(type, capture);
      if (content) trackBodyLogTask(capture.completion.then(() => content.finish()).then(result => {
        if ((this.captureVersions.get(type) ?? 0) !== version) return;
        if (incompleteReason) result = { ...result, projection: 'partial',
          ...(result.contentRef?.state === 'empty' || result.contentRef?.state === 'unavailable' && result.contentRef.reason === 'unsupported'
            ? { contentRef: { state: 'unavailable', reason: incompleteReason } } : {}) };
        if (result.contentRef?.state === 'unavailable' && result.contentRef.reason !== 'unsupported') result = { ...result, projection: 'partial' };
        const nativeId = this.capturedIds.get(type);
        this.canonicalContent.set(type, { ...result, ...(nativeId ? {} : {
          capture: result.contentRef?.state === 'available' ? { state: 'available' as const }
            : { state: 'unavailable' as const, reason: 'capture_failed' },
          nativeRef: { state: 'unavailable' as const, reason: nativeUnavailableReason ?? (nativeStorageFailed ? 'storage_failed' : incompleteReason ?? 'capture_failed') },
        }) });
        this.publishContent(type);
      }).catch(() => { content.abort('capture_failed'); }));
      return capture.body;
    } catch {
      this.addStep('body_logging_incomplete', { direction: type, reason: 'capture_failed', observer_incomplete: true });
      return body;
    }
  }

  private recordCapturedId(type: BodyType, id: string): void {
    this.capturedIds.set(type, id);
    const field = { request: 'reqBodyId', response: 'respBodyId', 'original-request': 'originalReqBodyId' } as const;
    if (this.fileLogEntry) {
      this.fileLogEntry[field[type]] = id;
    }
    if (this.attemptEntry) this.writeAttempt({ ...this.attemptEntry, [field[type]]: id });
    this.publishContent(type);
  }

  private publishContent(type: BodyType): void {
    if (this.linkage.operationId) return;
    if (!this.observationBinding || type === 'request' || type === 'response' && !this.clientTransportObserved) return;
    const id = this.capturedIds.get(type);
    const content = this.canonicalContent.get(type);
    if (!id && !content) return;
    try { this.dependencies.accessLogWriter?.patchContent({ requestId: this.observationBinding.requestId,
      direction: type === 'original-request' ? 'input' : 'output', content: {
        ...content, ...(id ? { capture: { state: 'available' as const }, nativeRef: { state: 'available' as const, ref: id },
          ...(this.nativeJson.has(type) && content?.contentRef?.state === 'unavailable' && content.contentRef.reason === 'unsupported'
            ? { contentRef: { state: 'available' as const, ref: id } } : {}),
        } : {}),
      } }); } catch { /* content cannot own proxy completion */ }
  }

  private unavailableContent(type: BodyType, reason?: string): void {
    const availability = reason ? { state: 'unavailable' as const, reason } : { state: 'empty' as const };
    this.canonicalContent.set(type, { capture: availability, nativeRef: availability, contentRef: availability,
      projection: reason ? 'partial' : 'complete' });
    this.publishContent(type);
  }

  inheritOriginalBody(source: RequestLogger): void {
    this.inheritedOriginalBody = true;
    if(this.dependencies.captureBody === false)return;
    const capture = source.bodyCaptures.get('original-request');
    if (!capture) {
      if (!source.originalWebSocketCapture) return;
      const completion = source.originalWebSocketCapture.then(() => {
        const id = source.capturedIds.get('original-request');
        if (id) this.recordCapturedId('original-request', id);
      });
      this.inheritedBodyCompletions.add(completion);
      return;
    }
    this.capturedTypes.add('original-request');
    const completion = capture.completion.then(() => {
      const id = source.capturedIds.get('original-request');
      if (id) this.recordCapturedId('original-request', id);
      else {
        const failure = source.steps.find(step => step.step === 'body_logging_incomplete' && step.detail?.direction === 'original-request');
        this.addStep('body_logging_incomplete', failure?.detail ?? { direction: 'original-request', reason: 'capture_failed', observer_incomplete: true });
      }
    });
    this.inheritedBodyCompletions.add(completion);
  }

  async bodyLoggingCompletion(): Promise<void> {
    await Promise.all([...this.bodyCaptures.values()].map(capture => capture.completion).concat([...this.inheritedBodyCompletions]));
  }

  stopBodyLogging(): void {
    this.finishWebSocketCapture();
    for (const capture of this.bodyCaptures.values()) capture.stop();
  }

  /** Only the HTTP root whose handler returned no response can finish unstarted output. */
  finishUnreturnedBodyLogging(): void {
    if (!this.observationBinding || this.linkage.operationId || this.transportType !== 'http' || this.clientTransportObserved) return;
    if (!this.inheritedOriginalBody && !this.capturedTypes.has('original-request') && !this.capturedIds.has('original-request') && !this.canonicalContent.has('original-request')) this.unavailableContent('original-request', 'not_captured');
    if (this.capturedTypes.has('response') || this.capturedIds.has('response') || this.canonicalContent.has('response')) return;
    const unavailable = { state: 'unavailable' as const, reason: 'not_captured' };
    const content = { capture: unavailable, nativeRef: unavailable, contentRef: unavailable, projection: 'partial' as const };
    this.canonicalContent.set('response', content);
    try {
      this.dependencies.accessLogWriter?.patchContent({ requestId: this.observationBinding.requestId, direction: 'output', content });
    } catch { /* content cannot own proxy completion */ }
  }

  /** The handler can still replace a failed attempt's response until request cleanup. */
  deferFileLog(): () => void {
    let release!: () => void;
    const ready = new Promise<void>(resolve => { release = resolve; });
    this.fileLogReady = this.fileLogReady ? Promise.all([this.fileLogReady, ready]).then(() => undefined) : ready;
    return release;
  }

  /** Route retries reuse one access record; only the current representation may update its IDs. */
  beginBodyLoggingAttempt(): void {
    for (const type of ['request', 'response'] as const) {
      this.resetBodyCapture(type);
    }
  }

  beginResponseBodyLogging(): void { this.resetBodyCapture('response'); }

  private resetBodyCapture(type: 'request' | 'response'): void {
    this.bodyCaptures.get(type)?.stop();
    this.bodyCaptures.delete(type);
    this.capturedTypes.delete(type);
    this.capturedIds.delete(type);
    this.canonicalContent.delete(type);
    this.nativeJson.delete(type);
    this.captureVersions.set(type, (this.captureVersions.get(type) ?? 0) + 1);
  }

  /**
   * 添加处理步骤（带耗时信息）
   * @param step 步骤名称
   * @param startedAt 同源单调 epoch 起点
   * @param endedAt 同源单调 epoch 终点
   * @param detail 步骤详情
   */
  addStepWithDuration(step: string, startedAt: number, endedAt: number, detail?: any) {
    this.appendSteps([{
      step,
      detail: detail === undefined ? undefined : JSON.parse(JSON.stringify(detail)),
      timestamp: this.toWallTimestamp(endedAt),
      duration: Math.round(Math.max(0, endedAt - startedAt) * 100) / 100, // 四舍五入到2位小数，确保非负
    }]);
  }

  /**
   * 测量并记录步骤耗时的辅助方法
   * @param step 步骤名称
   * @param fn 要执行的异步函数
   * @param detail 步骤详情（可选，也可以是返回详情的函数）
   * @returns 函数执行结果
   */
  async measureStep<T>(
    step: string,
    fn: () => Promise<T>,
    detail?: any | ((result: T) => any)
  ): Promise<T> {
    const startTime = requestLogNow();
    const result = await fn();
    const endedAt = requestLogNow();

    const finalDetail = typeof detail === 'function' ? detail(result) : detail;
    this.addStepWithDuration(step, startTime, endedAt, finalDetail);

    return result;
  }

  /**
   * 测量并记录同步步骤耗时
   * @param step 步骤名称
   * @param fn 要执行的同步函数
   * @param detail 步骤详情
   * @returns 函数执行结果
   */
  measureStepSync<T>(
    step: string,
    fn: () => T,
    detail?: any | ((result: T) => any)
  ): T {
    const startTime = requestLogNow();
    const result = fn();
    const endedAt = requestLogNow();

    const finalDetail = typeof detail === 'function' ? detail(result) : detail;
    this.addStepWithDuration(step, startTime, endedAt, finalDetail);

    return result;
  }

  /**
   * 设置请求体（用于记录）
   * @param body 请求体内容
   */
  setRequestBody(body: any) {
    if (this.dependencies.captureBody === false || this.dependencies.bodyParser) return;
    this.requestBody = body;
  }

  /**
   * 设置响应体（用于记录）
   * @param body 响应体内容
   */
  setResponseBody(body: any) {
    if (this.dependencies.captureBody === false || this.dependencies.bodyParser) return;
    this.responseBody = body;
  }

  /**
   * 设置请求头（用于记录）
   * @param headers 请求头
   */
  setRequestHeaders(headers: Record<string, string>) {
    if (this.transportType === 'websocket') return;
    if (!this.dependencies.headerStorage) return;
    this.requestHeaders = headersForLog(headers);
  }

  /**
   * 设置响应头（用于记录）
   * @param headers 响应头
   */
  setResponseHeaders(headers: Record<string, string>) {
    if (this.transportType === 'websocket') return;
    if (!this.dependencies.headerStorage) return;
    this.responseHeaders = headersForLog(headers);
  }

  /**
   * 设置原始请求头（转换前）
   * @param headers 原始请求头
   */
  setOriginalRequestHeaders(headers: Record<string, string>) {
    if (this.linkage.operationId) return;
    if (!this.dependencies.headerStorage) return;
    this.originalRequestHeaders = headersForLog(headers);
  }

  /**
   * 设置原始请求体（转换前）
   * @param body 原始请求体
   */
  setOriginalRequestBody(body: any) {
    if (this.dependencies.captureBody === false || this.dependencies.bodyParser) return;
    this.originalRequestBody = body;
  }

  /**
   * 设置转换后的路径（经过 pathRewrite）
   * @param path 转换后的路径
   */
  setTransformedPath(path: string) {
    this.transformedPath = path;
  }

  /**
   * 设置请求类型分类
   * @param type 请求类型: 'final' | 'retry' | 'recovery'
   */
  setRequestType(type: 'final' | 'retry' | 'recovery') {
    this.requestType = type;
  }

  /**
   * 完成请求并写入日志。同一进行中的调用共享 Promise；SQLite 入队成功后重复调用不会重复入队。
   * 入队前失败可重试，入队后的文件日志失败仅重试文件日志。
   * @param status HTTP 状态码
   * @param options 其他选项
   */
  complete(
    status: number,
    options?: RequestLogCompletionOptions,
    endedAt = requestLogNow(),
  ): Promise<void> {
    if (this.completionPromise) return this.completionPromise;
    if (this.completed) {
      return this.fileLogWritten ? Promise.resolve() : this.trackCompletion(this.writeFileLog());
    }

    if (this.completionEndedAt === undefined) {
      this.completionEndedAt = endedAt;
      this.endPhase(this.phase, endedAt);
    }
    return this.trackCompletion(this.completeOnce(status, options, this.completionEndedAt));
  }

  private trackCompletion(completion: Promise<void>): Promise<void> {
    this.completionPromise = completion;
    completion.then(
      () => { this.completionPromise = null; },
      () => { this.completionPromise = null; },
    );
    return completion;
  }

  private async completeOnce(
    status: number,
    options: RequestLogCompletionOptions | undefined,
    endedAt: number,
  ): Promise<void> {
    this.finishWebSocketCapture();
    const recordedStatus = this.upstreamHttpStatus;
    const duration = Math.max(0, endedAt - this.startTime);

    // 保存 body（如果启用）
    let reqBodyId: string | null = null;
    let respBodyId: string | null = null;

    if (!this.capturedTypes.has('request') && this.requestBody !== null && this.requestBody !== undefined && this.dependencies.bodyStorage) {
      reqBodyId = await this.saveBody(this.requestBody, 'request');
    }

    if (!this.capturedTypes.has('response') && this.responseBody !== null && this.responseBody !== undefined && this.dependencies.bodyStorage) {
      // 错误响应（>=400）不受大小限制
      const isErrorResponse = status >= 400;
      respBodyId = await this.saveBody(this.responseBody, 'response', isErrorResponse);
    }

    // 保存 headers（默认启用）
    let reqHeaderId: string | null = null;
    let respHeaderId: string | null = null;
    let originalReqHeaderId: string | null = null;

    if (this.requestHeaders && this.dependencies.headerStorage) {
      reqHeaderId = await this.dependencies.headerStorage.save(
        this.requestId,
        this.requestHeaders,
        'request'
      );
    }

    if (this.responseHeaders && this.dependencies.headerStorage) {
      respHeaderId = await this.dependencies.headerStorage.save(
        this.requestId,
        this.responseHeaders,
        'response'
      );
    }

    if (this.originalRequestHeaders && this.dependencies.headerStorage) {
      originalReqHeaderId = await this.dependencies.headerStorage.save(
        this.requestId,
        this.originalRequestHeaders,
        'original-request'
      );
    }

    // 保存原始请求体（如果有）
    let originalReqBodyId: string | null = null;

    if (!this.capturedTypes.has('original-request') && this.originalRequestBody !== null && this.originalRequestBody !== undefined && this.dependencies.bodyStorage) {
      originalReqBodyId = await this.saveBody(this.originalRequestBody, 'original-request');
    }
    for (const [type, id] of [['original-request', originalReqBodyId], ['response', respBodyId]] as const) {
      if (!id) continue;
      this.canonicalContent.set(type, { projection: 'complete', contentRef: { state: 'available', ref: id } });
      this.recordCapturedId(type, id);
    }

    // 构建日志条目
    const protocolError = options?.protocolError ?? this.protocolError;
    const upstream = options?.upstream === undefined ? undefined : urlForLog(options.upstream);
    if (protocolError?.source === 'transport') this.recordExecutionCause({ kind: 'transport_error', code: protocolError.code ?? 'upstream_stream_failed' });
    const reportedProtocolOutcome = this.attemptProtocolObservation ? this.attemptProtocol?.protocolOutcome : options?.protocolOutcome ?? this.observedProtocol?.protocolOutcome;
    const protocolCode = this.attemptProtocolObservation ? this.attemptProtocol?.protocolCode : options?.protocolCode ?? this.observedProtocol?.protocolCode;
    const protocolOutcome = this.websocketProtocol ?? (this.transportType === 'websocket' && reportedProtocolOutcome === 'completed' ? undefined : reportedProtocolOutcome);
    const reportedErrorMessage = diagnosticMessage(protocolError) ?? options?.errorMessage;
    if (reportedErrorMessage !== undefined) this.explicitErrorMessage = messageForLog(reportedErrorMessage);
    const errorMessage = this.explicitErrorMessage ?? this.protocolOutcomeErrorMessage;
    if (protocolError) this.addStep('response_error', { ...protocolError, message: messageForLog(protocolError.message) });
    const logEntry = {
      ...this.linkage,
      scope: 'request' as const,
      revision: this.attemptRevision + 1,
      requestId: this.requestId,
      timestamp: this.wallStartTime,
      method: this.method,
      transportType: this.transportType,
      path: this.path,
      status: recordedStatus,
      duration,
      processingSteps: this.steps.length > 0 ? this.steps : undefined,
      reqBodyId: this.capturedIds.get('request') ?? reqBodyId ?? undefined,
      respBodyId: this.capturedIds.get('response') ?? respBodyId ?? undefined,
      reqHeaderId: reqHeaderId || undefined,
      respHeaderId: respHeaderId || undefined,
      originalReqHeaderId: originalReqHeaderId || undefined,
      originalReqBodyId: this.capturedIds.get('original-request') ?? originalReqBodyId ?? undefined,
      transformedPath: this.transformedPath || undefined,
      // 故障转移相关字段
      isFailoverAttempt: this.isFailoverAttempt || undefined,
      parentRequestId: this.parentRequestId || undefined,
      attemptNumber: this.attemptNumber || undefined,
      attemptUpstream: this.attemptUpstream || undefined,
      requestType: this.requestType,
      protocolCode: this.websocketProtocol ? this.websocketProtocolCode : protocolCode,
      routePath: options?.routePath,
      upstream,
      transformer: options?.transformer,
      authSuccess: options?.authSuccess,
      authLevel: options?.authLevel,
      protocolOutcome,
      transportOutcome: this.transportOutcome,
      transportCode: this.transportCode,
      errorMessage,
    };
    this.metadata = {
      routePath: options?.routePath,
      upstream, transformer: options?.transformer, transformedPath: this.transformedPath ?? undefined,
      authSuccess: options?.authSuccess, authLevel: options?.authLevel, errorMessage,
      reqHeaderId: reqHeaderId ?? undefined, respHeaderId: respHeaderId ?? undefined, originalReqHeaderId: originalReqHeaderId ?? undefined,
      processingSteps: this.steps.length ? this.steps : undefined,
    };
    if (this.clientTransportObserved) this.publishMetadata(this.metadata);

    this.fileLogEntry = {
      ...this.linkage,
      scope: 'request',
      revision: this.attemptRevision + 1,
      requestId: this.requestId,
      timestamp: this.wallStartTime,
      method: this.method,
      transportType: this.transportType,
      path: this.path,
      status: recordedStatus,
      duration,
      routePath: options?.routePath,
      upstream,
      transformer: options?.transformer,
      transformedPath: this.transformedPath || undefined,
      authSuccess: options?.authSuccess,
      authLevel: options?.authLevel,
      errorMessage,
      reqBodyId: this.capturedIds.get('request') ?? reqBodyId ?? undefined,
      respBodyId: this.capturedIds.get('response') ?? respBodyId ?? undefined,
      reqHeaderId: reqHeaderId || undefined,
      respHeaderId: respHeaderId || undefined,
      originalReqHeaderId: originalReqHeaderId || undefined,
      originalReqBodyId: this.capturedIds.get('original-request') ?? originalReqBodyId ?? undefined,
      // 故障转移相关字段
      isFailoverAttempt: this.isFailoverAttempt || undefined,
      parentRequestId: this.parentRequestId || undefined,
      attemptNumber: this.attemptNumber || undefined,
      attemptUpstream: this.attemptUpstream || undefined,
      requestType: this.requestType,
      protocolOutcome,
      protocolCode: this.websocketProtocol ? this.websocketProtocolCode : protocolCode,
      transportOutcome: this.transportOutcome,
      transportCode: this.transportCode,
    };

    // Bounded admission is independent of the immutable attempt file sink.
    this.writeAttempt(logEntry);
    this.completed = true;
    await this.writeFileLog();
  }

  private async saveBody(body: unknown, type: 'request' | 'response' | 'original-request', isError = false): Promise<string | null> {
    const storage = this.dependencies.bodyStorage;
    if (!storage) return null;
    const bodyId = await storage.save(this.requestId, body, type, isError);
    const config = storage.getConfig?.();
    if (!bodyId && config?.enabled && !isError) {
      try {
        const serialized = typeof body === 'string' ? body : JSON.stringify(body);
        if (serialized !== undefined) {
          const bytes = Buffer.byteLength(serialized);
          if (bytes > config.maxSize) this.addStep('body_recording_skipped', {
            type, reason: 'size_limit', bytes, maxBytes: config.maxSize,
          });
        }
      } catch {
        // Storage already handles serialization failures; diagnostics must not
        // make a successful proxy request fail during log completion.
      }
    }
    return bodyId;
  }

  private async writeFileLog(): Promise<void> {
    if (this.ownsRequestSteps) return;
    if (this.executionRequired && !this.executionStarted) return;
    const writer = this.dependencies.fileLogWriter;
    if (!writer || this.fileLogTask || this.fileLogWritten || !this.fileLogEntry) return;
    // complete() may run before the returned response reaches EOF. Do not wait here:
    // that would prevent the very EOF needed to release this diagnostic record.
    if (this.deferTransportFileLog && (!this.clientTransportObserved || this.transportOutcome === 'pending')) return;
    if (this.fileLogReady || this.bodyCaptures.size || this.inheritedBodyCompletions.size) {
      // JSONL is immutable after flush: enqueue only when its body references are final.
      // The task is part of the logging shutdown flush, never the HTTP completion wait.
      this.fileLogTask = (this.fileLogReady ?? Promise.resolve()).then(() => this.bodyLoggingCompletion()).then(async () => {
        const accepted = await writer.write(this.fileLogEntry!);
        if (accepted === false) {
          this.fileLogTask = undefined;
          return;
        }
        this.fileLogWritten = true;
      }).catch(error => {
        this.fileLogTask = undefined;
        console.error('Failed to enqueue completed body log:', { requestId: this.requestId, error });
      });
      trackBodyLogTask(this.fileLogTask);
      return;
    }
    if (this.fileLogWritePromise) return this.fileLogWritePromise;
    const write = Promise.resolve(writer.write(this.fileLogEntry)).then(accepted => {
      if (accepted === false) return;
      this.fileLogWritten = true;
    });
    this.fileLogWritePromise = write;
    try { await write; } finally { if (this.fileLogWritePromise === write) this.fileLogWritePromise = null; }
  }

  /** The request handler enables this before any completion can serialize a final JSONL record. */
  deferFileLogUntilTransportObserved(): void {
    this.deferTransportFileLog = true;
  }

  /** The attempt was superseded or the handler threw before returning a response. */
  releaseUnreturnedTransportFileLog(): void {
    this.deferTransportFileLog = false;
    this.enqueueReadyFileLog();
  }

  private enqueueReadyFileLog(): void {
    if (this.fileLogEntry && !this.fileLogWritten) {
      void this.writeFileLog().catch(error => console.error('Failed to enqueue transport file log:', error));
    }
  }

  /** 显式持久化没有 upstream attempt 的 root final 记录。 */
  async persistRoot(
    status: number,
    options?: RequestLogCompletionOptions,
    endedAt?: number,
  ): Promise<void> {
    if (this.rootPersisted) return;
    await this.complete(status, options, endedAt);
    this.rootPersisted = true;
  }

  async persistStreamResponseBody(body: unknown): Promise<string | null> {
    return this.dependencies.bodyStorage?.save(this.requestId, body, 'response', true) ?? null;
  }

  updateStreamResponseBodyId(bodyId: string): void {
    this.recordCapturedId('response', bodyId);
  }

  /** Publish in-progress metadata without saving bodies or finalizing plugin/accounting hooks. */
  beginTransport(status: number, options: Pick<RequestLogCompletionOptions, 'routePath' | 'upstream'> = {}): void {
    this.clientTransportObserved = true;
    if (!this.inheritedOriginalBody && !this.capturedTypes.has('original-request') && !this.canonicalContent.has('original-request')) this.unavailableContent('original-request', 'not_captured');
    if (!this.capturedTypes.has('response') && !this.canonicalContent.has('response')) this.unavailableContent('response', 'not_captured');
    const upstream = options.upstream === undefined ? undefined : urlForLog(options.upstream);
    this.publishMetadata(this.metadata ?? { routePath: options.routePath, upstream, processingSteps: this.steps });
    this.publishContent('response');
    this.updateTransportOutcome('pending');
    if (this.completed || this.transportStarted) return;
    this.transportStarted = true;
    this.writeAttempt({
      ...this.linkage,
      scope: 'request',
      revision: this.attemptRevision + 1,
      requestId: this.requestId, timestamp: this.wallStartTime, method: this.method, path: this.path,
      transportType: this.transportType,
      status: this.upstreamHttpStatus, duration: Math.max(0, requestLogNow() - this.startTime),
      processingSteps: this.steps.length ? this.steps : undefined,
      requestType: this.requestType, isFailoverAttempt: this.isFailoverAttempt,
      parentRequestId: this.parentRequestId ?? undefined, attemptNumber: this.attemptNumber ?? undefined,
      attemptUpstream: this.attemptUpstream ?? undefined, routePath: options.routePath, upstream,
      transportOutcome: 'pending',
    });
  }

  updateTransportOutcome(outcome: TransportOutcome, code?: string): void {
    if (outcome === 'completed') this.executionEnded = true;
    this.transportOutcome = outcome;
    this.transportCode = code;
    if (this.fileLogEntry) { this.fileLogEntry.transportOutcome = outcome; this.fileLogEntry.transportCode = code; }
    if (this.attemptEntry) this.writeAttempt({ ...this.attemptEntry, transportOutcome: outcome, transportCode: code });
    if (this.clientTransportObserved && outcome !== 'pending') this.enqueueReadyFileLog();
  }

  /** Earlier attempts observe their upstream; the returned response owns the final observation. */
  updateUpstreamTransportOutcome(outcome: TransportOutcome, code?: string): void {
    if (outcome === 'completed') this.executionEnded = true;
    if (!this.clientTransportObserved) this.updateTransportOutcome(outcome, code);
  }

  updateProtocolOutcome(
    outcome: 'completed' | 'failed' | 'incomplete' | 'cancelled',
    _success: boolean,
    code?: string,
    error?: RawResponseError,
  ): void {
    if (error?.source === 'transport') this.recordExecutionCause({ kind: 'transport_error', code: error.code ?? 'upstream_stream_failed' });
    if (this.transportType === 'websocket') {
      if (this.websocketProtocol) { outcome = this.websocketProtocol; code = this.websocketProtocolCode; }
      else if (outcome === 'completed') return;
    }
    if (!this.attemptProtocolObservation) this.observedProtocol = { protocolOutcome: outcome, protocolCode: code };
    if (error) this.protocolError = error;
    const message = diagnosticMessage(error);
    if (message) {
      this.explicitErrorMessage = messageForLog(message);
      this.protocolOutcomeErrorMessage = this.explicitErrorMessage;
    }
    else if (!this.protocolOutcomeErrorMessage && (outcome === 'failed' || outcome === 'incomplete')) {
      this.protocolOutcomeErrorMessage = `Response stream ${outcome}${code ? ` (${code})` : ''}`;
    }
    const errorMessage = this.explicitErrorMessage ?? this.protocolOutcomeErrorMessage;
    if (this.attemptEntry) this.writeAttempt({ ...this.attemptEntry, ...(this.websocketProtocol ? { protocolOutcome: this.websocketProtocol, protocolCode: this.websocketProtocolCode }
      : this.attemptProtocolObservation ? this.attemptProtocol : this.observedProtocol),
      errorMessage: errorMessage ?? this.attemptEntry.errorMessage });
    if (this.fileLogEntry && errorMessage) this.fileLogEntry.errorMessage = errorMessage;
    if (this.clientTransportObserved && errorMessage) this.publishMetadata({ errorMessage });
  }

  private writeAttempt(entry: AccessLogEntry): void {
    if (this.ownsRequestSteps) return;
    if (this.executionRequired && !this.executionStarted) return;
    this.attemptEntry = { ...entry, revision: ++this.attemptRevision };
    try { this.dependencies.accessLogWriter?.writeAttempt(this.attemptEntry); }
    catch { /* diagnostic admission does not own the request */ }
  }

  private publishMetadata(metadata: LogRequestMetadata): void {
    if (!this.observationBinding) return;
    if (this.linkage.operationId) {
      const { reqHeaderId: _request, respHeaderId: _response, originalReqHeaderId: _original, ...rest } = metadata;
      metadata = rest;
    }
    if (!this.ownsRequestSteps) {
      const { processingSteps: _, ...rest } = metadata;
      metadata = rest;
    }
    try { this.dependencies.accessLogWriter?.patchMetadata({ ...this.observationBinding, metadata }); }
    catch { /* metadata updates never own forwarding */ }
  }

  /**
   * 获取 Request ID（用于日志关联）
   */
  getRequestId(): string {
    return this.requestId;
  }

  /**
   * 获取请求基本信息（用于传统日志输出）
   */
  getRequestInfo() {
    return {
      requestId: this.requestId,
      method: this.method,
      url: this.path,
    };
  }

  /**
   * 获取所有处理步骤（用于步骤传递）
   * @returns 处理步骤数组的副本
   */
  getSteps(): ProcessingStep[] {
    return [...this.steps];
  }

  /**
   * 批量添加处理步骤（用于步骤合并）
   * @param steps 要添加的步骤数组
   */
  addSteps(steps: ProcessingStep[]) {
    this.appendSteps(JSON.parse(JSON.stringify(steps)));
  }
}
