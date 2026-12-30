import type { ChainEntry, LogEntry, ProtocolOutcome, RequestResult, ResultState, TransportOutcome } from '../../../api/logs';
import { RESULT_STATES } from '../../../api/logs';

export { RESULT_STATES };
export const TRANSPORT_OUTCOMES: TransportOutcome[] = ['pending', 'completed', 'failed', 'cancelled', 'unknown'];
export const PROTOCOL_OUTCOMES: ProtocolOutcome[] = ['completed', 'failed', 'incomplete', 'cancelled'];

export function transportTypeLabel(value: LogEntry['transportType']): string {
  return value === 'http' ? 'HTTP' : value === 'websocket' ? 'WS' : '—';
}

// A saved projection alone is not a readable copy of the original payload.
export function bodyStatus(view: LogEntry['input'], t: (key: string) => string): string {
  const { capture, nativeRef, contentRef } = view;
  if (capture.state === 'pending' || nativeRef.state === 'pending' || contentRef.state === 'pending') return t('logs.capture.pending');
  if (capture.state === 'empty' && nativeRef.state === 'empty') return t('logs.capture.empty');
  if (nativeRef.state === 'available') return t('logs.capture.available');
  if (contentRef.state === 'available' && nativeRef.state === 'unavailable' && nativeRef.reason !== 'expired') {
    return t('logs.capture.noOriginal');
  }
  const reason = nativeRef.state === 'unavailable' ? nativeRef.reason
    : capture.state === 'unavailable' ? capture.reason : undefined;
  if (reason) {
    const key = `logs.capture.reasons.${reason}`;
    const label = t(key);
    return label === key ? `${t('logs.capture.unavailable')} · ${reason}` : label;
  }
  return t('logs.capture.unavailable');
}

export function transportOutcome(value: unknown): TransportOutcome {
  return TRANSPORT_OUTCOMES.includes(value as TransportOutcome) ? value as TransportOutcome : 'unknown';
}

export function chainResultState(chain: ChainEntry): ResultState {
  return chain.result.state;
}

export function resultStateTone(state: ResultState | undefined): string {
  switch (state) {
    case 'succeeded': return 'border-emerald-500/60 bg-emerald-500/10 text-emerald-300';
    case 'failed': return 'border-red-500/60 bg-red-500/10 text-red-300';
    case 'cancelled': return 'border-amber-500/60 bg-amber-500/10 text-amber-300';
    case 'incomplete': return 'border-amber-500/60 border-dashed bg-amber-500/10 text-amber-300';
    case 'running': return 'border-nexus-500/60 bg-nexus-500/10 text-nexus-300';
    case 'unconfirmed':
    default:
      return 'border-carbon-500 bg-carbon-700/50 text-zinc-400';
  }
}

export function getStatusToneClass(status: number | null | undefined): string {
  if (httpStatusLabel(status) === '—' || typeof status !== 'number') return 'border-carbon-500 bg-carbon-700/50 text-zinc-400';
  if (status < 200) return 'border-carbon-500 bg-carbon-700/50 text-zinc-300';
  if (status < 300) return 'border-emerald-500/60 bg-emerald-500/10 text-emerald-300';
  if (status < 400) return 'border-nexus-500/60 bg-nexus-500/10 text-nexus-300';
  if (status < 500) return 'border-amber-500/60 bg-amber-500/10 text-amber-300';
  return 'border-red-500/60 bg-red-500/10 text-red-300';
}

export function transportTone(value: unknown): string {
  switch (transportOutcome(value)) {
    case 'completed': return 'border-emerald-500/60 bg-emerald-500/10 text-emerald-300';
    case 'failed': return 'border-red-500/60 bg-red-500/10 text-red-300';
    case 'cancelled': return 'border-amber-500/60 bg-amber-500/10 text-amber-300';
    case 'pending': return 'border-nexus-500/60 bg-nexus-500/10 text-nexus-300';
    default: return 'border-carbon-500 bg-carbon-700/50 text-zinc-400';
  }
}

export function protocolTone(value: unknown): string {
  switch (value) {
    case 'completed': return 'border-emerald-500/60 bg-emerald-500/10 text-emerald-300';
    case 'failed': return 'border-red-500/60 bg-red-500/10 text-red-300';
    case 'cancelled': return 'border-amber-500/60 bg-amber-500/10 text-amber-300';
    case 'incomplete': return 'border-amber-500/60 border-dashed bg-amber-500/10 text-amber-300';
    default: return 'border-carbon-500 bg-carbon-700/50 text-zinc-400';
  }
}

export function httpStatusLabel(status: number | null | undefined): string {
  return typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599 ? String(status) : '—';
}

/** Translate recorded transport causes; unknown codes remain verbatim. */
export function transportExplanation(code: string | undefined): string | undefined {
  const keys: Record<string, string> = {
    request_timeout: 'logs.detail.requestTimeout',
    first_response_timeout: 'logs.detail.firstResponseTimeout',
    stream_read_failed: 'logs.detail.streamReadFailed',
    client_cancelled: 'logs.detail.clientCancelled',
  };
  return code ? keys[code] : undefined;
}

/**
 * Format result confirmation detail: basis/code or unconfirmed reason using i18n.
 */
export function resultExplanation(
  result: RequestResult | undefined,
  t: (key: string, values?: any) => string,
): string {
  if (!result) return '';
  if (result.state === 'unconfirmed') {
    return result.reason
      ? t('logs.resultExplanation.unconfirmedWithReason', { values: { reason: result.reason } })
      : t('logs.resultExplanation.unconfirmed');
  }
  if (result.state === 'running') {
    return t('logs.resultExplanation.running');
  }
  if (result.basis === 'http' && result.code) return `HTTP ${result.code}`;
  const basis = t(`logs.basis.${result.basis}`);
  return result.code ? `${basis} · ${result.code}` : basis;
}

/**
 * Unified presentation view for a log/chain entry's result.
 * Avoids duplicating result selection logic across label and tooltip.
 */
export interface EntryResultPresentation {
  text: string;
  title: string;
}

export function entryResultPresentation(
  entry: {
    scope?: string;
    result?: RequestResult;
    status?: number | null;
    closeCode?: number;
    transport?: { httpStatus?: number | null; closeCode?: number };
  },
  t: (key: string, values?: any) => string,
): EntryResultPresentation {
  const result = entry.result;
  if (!result) return { text: '—', title: '' };

  if (entry.scope === 'connection') {
    const httpStatus = entry.transport?.httpStatus ?? entry.status;
    const closeCode = entry.transport?.closeCode ?? entry.closeCode;

    if (result.state === 'running') {
      return {
        text: t('logs.connectionResults.running'),
        title: t('logs.connectionExplanation.running'),
      };
    }
    if (result.state === 'succeeded') {
      const isKnownNormal = closeCode === 1000 || closeCode === 1001;
      return {
        text: isKnownNormal
          ? t('logs.connectionResults.closedNormal')
          : t('logs.connectionResults.closedEnded'),
        title: isKnownNormal
          ? t('logs.connectionExplanation.closedNormalWithCode', { values: { code: closeCode } })
          : t('logs.connectionExplanation.closedEnded'),
      };
    }
    if (result.state === 'cancelled') {
      return {
        text: t('logs.connectionResults.cancelled'),
        title: t('logs.connectionExplanation.cancelled'),
      };
    }
    if (result.state === 'unconfirmed') {
      return {
        text: t('logs.connectionResults.unconfirmed'),
        title: result.reason
          ? t('logs.connectionExplanation.unconfirmedWithReason', { values: { reason: result.reason } })
          : t('logs.connectionExplanation.unconfirmed'),
      };
    }
    if (result.state === 'failed') {
      if (typeof httpStatus === 'number' && httpStatus >= 400) {
        return {
          text: t('logs.connectionResults.handshakeFailed'),
          title: t('logs.connectionExplanation.handshakeFailedWithStatus', { values: { status: httpStatus } }),
        };
      }
      if (closeCode !== undefined && closeCode !== 1000 && closeCode !== 1001) {
        return {
          text: t('logs.connectionResults.closedAbnormal'),
          title: t('logs.connectionExplanation.closedAbnormalWithCode', { values: { code: closeCode } }),
        };
      }
      return {
        text: t('logs.connectionResults.failed'),
        title: result.code
          ? t('logs.connectionExplanation.failedWithCode', { values: { code: result.code } })
          : t('logs.connectionExplanation.failed'),
      };
    }
  }

  return {
    text: t(`logs.resultStates.${result.state}`),
    title: resultExplanation(result, t),
  };
}

export function listResultPresentation(
  { scope, result }: Pick<LogEntry, 'scope' | 'result'>,
  t: (key: string, values?: any) => string,
): EntryResultPresentation {
  let key = `logs.resultStates.${result.state}`;
  if (scope === 'connection') {
    if (result.state === 'succeeded') key = 'logs.connectionResults.ended';
    if (result.state === 'failed') key = 'logs.connectionResults.failed';
  }
  return { text: t(key), title: scope === 'connection' ? '' : resultExplanation(result, t) };
}

/** Accept exact status lists and HTTP classes, without silently truncating invalid input. */
export function parseStatusFilter(input: string): number | number[] | undefined {
  if (!input.trim()) return undefined;
  const values = input.trim().split(/[,，、\s]+/).flatMap(token => {
    if (/^[1-5]xx$/i.test(token)) {
      const base = Number(token[0]) * 100;
      return Array.from({ length: 100 }, (_, index) => base + index);
    }
    if (!/^[1-5]\d\d$/.test(token)) throw new Error('logs.invalidStatus');
    return [Number(token)];
  });
  const unique = [...new Set(values)];
  return unique.length === 1 ? unique[0] : unique;
}

export function diagnosticExport(log: LogEntry): Record<string, unknown> {
  return {
    result: log.result,
    transport: log.transport,
    closeCode: log.closeCode,
    transportType: log.transportType,
  };
}
