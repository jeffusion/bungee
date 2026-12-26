import { randomUUID } from 'node:crypto';
import { logger } from '../logger';
import { ANONYMOUS_PRINCIPAL, type DataAuthenticationResult } from '../plugin-extensions';
import type { ServingConfigWorker } from '../config-publication/coordinator-types';
import { parseWorkerTransportSecret, type TrustedServingTarget } from '../config-worker/private-transport';
import { privateRequestHeaders, publicResponseHeaders, requestsUpgrade } from './headers';
import type { AdmissionWorker } from '../ingress/admission-set';
import type { RequestLogFactWriter } from '../gateway/request-log-contracts';

export function selectedObservationOwner(worker: AdmissionWorker | ServingConfigWorker): string | undefined {
  const instanceId = 'worker_instance_id' in worker ? worker.worker_instance_id : worker.process.identity.worker_instance_id;
  return worker.boot_nonce ? `${instanceId}:${worker.boot_nonce}` : undefined;
}

export interface AdmittedWorkerSelector {
  readonly websocketMaxConnections?: number | null;
  readonly websocketMaxMessageBytes?: number;
  readonly requestLoggingEnabled?: boolean;
  subscribeWebSocketMessagePolicy?(listener: (maxMessageBytes: number) => void): () => void;
  acquire(): {
    readonly worker: AdmissionWorker | ServingConfigWorker | null;
    readonly servingTarget?: TrustedServingTarget;
    readonly retirementSignal?: AbortSignal;
    release(): void;
  };
}

export type ForwardPublicRequestOptions = {
  readonly admission: AdmittedWorkerSelector;
  readonly transportSecret: string;
  readonly authenticate?: (request: Request) => DataAuthenticationResult | null;
  readonly ownerId?: string;
  readonly requestLogWriter?: Pick<RequestLogFactWriter, 'beginRequest' | 'bindObservation' | 'patchTransport' | 'writeSemantic' | 'patchContent'>;
};

type BunForwardRequestInit = RequestInit & {
  readonly maxRedirects: 0;
  readonly decompress: false;
  readonly timeout: false;
  readonly duplex: 'half';
};

const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8' } as const;

function errorResponse(status: 499 | 502 | 503): Response {
  const error = status === 503 ? 'service_unavailable' : status === 502 ? 'bad_gateway' : 'client_closed_request';
  const headers = new Headers(JSON_HEADERS);
  if (status === 503) headers.set('retry-after', '1');
  return Response.json({ error }, { status, headers });
}

function responseBodyAllowed(method: string, status: number): boolean {
  return method !== 'HEAD' && status !== 204 && status !== 205 && status !== 304;
}

async function forwardToSelectedWorker(
  request: Request,
  options: ForwardPublicRequestOptions,
  requestId: string,
  trustedPeer?: string,
): Promise<Response> {
  const notApplicable = (code: string) => {
    if (!options.ownerId || !options.admission.requestLoggingEnabled) return;
    for (const direction of ['input', 'output'] as const) {
      try { options.requestLogWriter?.patchContent({ requestId, direction, content: {
        capture: { state: 'unavailable', reason: 'not_captured' }, projection: 'partial',
        contentRef: { state: 'unavailable', reason: 'not_captured' }, nativeRef: { state: 'unavailable', reason: 'not_captured' },
      } }); } catch { /* local rejection has no body collector */ }
    }
    try { options.requestLogWriter?.writeSemantic({ requestId, ownerId: options.ownerId,
      observationOwnerId: options.ownerId, revision: 1, kind: 'closed', observation: 'complete', observationEndedAt: Date.now(),
      executionCause: { kind: 'rejected', code } }); }
    catch { /* no worker was selected; logging remains optional */ }
  };
  if (request.method.toUpperCase() === 'CONNECT') {
    notApplicable('method_not_allowed');
    return Response.json({ error: 'method_not_allowed' }, { status: 405, headers: JSON_HEADERS });
  }
  if (requestsUpgrade(request)) {
    notApplicable('upgrade_required');
    return Response.json({ error: 'upgrade_required' }, {
      status: 426,
      headers: { ...JSON_HEADERS, upgrade: 'websocket' },
    });
  }

  const auth = options.authenticate?.(request);
  const identity: import('../config-worker/private-transport').TrustedDataIdentity = { requestId, principal: ANONYMOUS_PRINCIPAL,
    ...(auth?.authentication && { authentication: auth.authentication }) };
  const lease = options.admission.acquire();
  const worker = lease.worker;
  if (worker === null) {
    lease.release();
    notApplicable('service_unavailable');
    return errorResponse(503);
  }
  const observationOwnerId = options.ownerId && options.admission.requestLoggingEnabled
    ? selectedObservationOwner(worker) : undefined;
  if (options.ownerId && observationOwnerId) {
    identity.requestLog = { ownerId: options.ownerId, observationOwnerId };
    try { options.requestLogWriter?.bindObservation({ requestId, ...identity.requestLog }); }
    catch { /* logging cannot own worker selection */ }
  }
  const method = request.method.toUpperCase();
  const startedAt = performance.now();
  const signal = lease.retirementSignal === undefined ? request.signal
    : AbortSignal.any([request.signal, lease.retirementSignal]);
  try {
    const originalUrl = new URL(request.url);
    const privateUrl = `http://127.0.0.1:${worker.private_port}${originalUrl.pathname}${originalUrl.search}`;
    const init = {
      method: request.method,
      headers: privateRequestHeaders(request, options.transportSecret, trustedPeer, identity, lease.servingTarget),
      body: method === 'GET' || method === 'HEAD' ? null : request.body,
      signal,
      redirect: 'manual',
      maxRedirects: 0,
      decompress: false,
      timeout: false,
      duplex: 'half',
    } satisfies BunForwardRequestInit;
    const response = await Bun.fetch(privateUrl, init);
    return new Response(responseBodyAllowed(method, response.status) ? response.body : null, {
      status: response.status,
      statusText: response.statusText,
      headers: publicResponseHeaders(response.headers),
    });
  } catch {
    const status = request.signal.aborted ? 499 : lease.retirementSignal?.aborted ? 503 : 502;
    const errorCode = status === 499 ? 'client_closed_request' : status === 503 ? 'service_unavailable' : 'bad_gateway';
    try {
      logger.warn({ ingressForwarding: {
        phase: 'private_response_headers',
        correlation_id: requestId,
        error_code: errorCode,
        elapsed_ms: Math.max(0, Math.round(performance.now() - startedAt)),
      } }, 'Ingress private request forwarding failed');
    } catch { /* diagnostics must not alter the controlled proxy response */ }
    return errorResponse(status);
  } finally {
    // The handoff tracks acceptance at the response headers. The signal still owns the body.
    lease.release();
  }
}

export function createPublicRequestForwarder(
  options: ForwardPublicRequestOptions,
): (request: Request, trustedPeer?: string, requestId?: string) => Promise<Response> {
  const forwardingOptions = {
    admission: options.admission,
    authenticate: options.authenticate,
    ownerId: options.ownerId,
    requestLogWriter: options.requestLogWriter,
    transportSecret: parseWorkerTransportSecret(options.transportSecret),
  } satisfies ForwardPublicRequestOptions;
  return (request, trustedPeer, requestId = randomUUID()) => forwardToSelectedWorker(
    request, forwardingOptions, requestId, trustedPeer,
  );
}
