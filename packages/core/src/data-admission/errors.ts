export const WORKER_RPC_ATTEMPT_TIMEOUT_MS = 1_000;

export interface DataAdmissionErrorDetails { message?: string; param?: string; event?: string; type?: string }
function safeEventName(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  return typeof value === 'string' && /^(?:[A-Za-z0-9_.:-]{1,96}|\[(?:MISSING|INVALID|REDACTED)\])$/.test(value)
    ? value : '[INVALID]';
}
function safeDetails(details?: DataAdmissionErrorDetails): DataAdmissionErrorDetails | undefined {
  if (!details) return undefined;
  const message = typeof details.message === 'string' && details.message.length <= 512 && !/[\x00-\x1f\x7f]/.test(details.message) ? details.message : undefined;
  const param = typeof details.param === 'string' && details.param.length <= 256 && /^[a-zA-Z_$][\w.$\[\]-]*$/.test(details.param) ? details.param : undefined;
  const event = safeEventName(details.event), type = safeEventName(details.type);
  return message === undefined && param === undefined && event === undefined && type === undefined
    ? undefined : Object.freeze({ message, param, event, type });
}
/** Shared inert error contract; importing it never loads admission runtime modules. */
export class DataAdmissionError extends Error {
  readonly name = 'DataAdmissionError';
  readonly details?: DataAdmissionErrorDetails;
  constructor(readonly status: number, readonly code: string, readonly retryAfter?: number, details?: DataAdmissionErrorDetails,
    readonly source?: 'response_plugin') {
    super(code); this.details = safeDetails(details);
  }
}

/** Plugin bundles have their own class identity; normalize their explicit error contract. */
export function normalizeAdmissionError(error: unknown): DataAdmissionError | null {
  if (error instanceof DataAdmissionError) return error;
  if (!(error instanceof Error) || error.name !== 'DataAdmissionError') return null;
  const value = error as Error & {status?: unknown; code?: unknown; retryAfter?: unknown; details?: DataAdmissionErrorDetails; source?: unknown};
  if (typeof value.status !== 'number' || ![401,403,409,422,429,502,503].includes(value.status)
    || typeof value.code !== 'string' || !/^[a-zA-Z0-9_.-]{1,128}$/.test(value.code)
    || (value.retryAfter !== undefined && (typeof value.retryAfter !== 'number' || !Number.isFinite(value.retryAfter) || value.retryAfter < 0))) return null;
  return new DataAdmissionError(value.status,value.code,value.retryAfter as number | undefined,value.details,
    value.source === 'response_plugin' ? value.source : undefined);
}
