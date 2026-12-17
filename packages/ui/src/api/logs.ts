import { api } from './client';
import { getToken } from '$stores/auth';
import type { RequestLogScope } from '../types';
import type { RedactionHit } from '@jeffusion/bungee-types';

export type RedactionEvidence = { hits: RedactionHit[]; truncated: boolean; revision?: number };
export type LoggedBody = { bodyId: string; content: unknown; redaction?: RedactionEvidence };

export type { RequestLogScope };

export interface ProcessingStep {
  step: string;
  detail?: any;
  timestamp: number;
  /** 步骤耗时（毫秒），如果提供则优先使用 */
  duration?: number;
}

export type ResultState = 'running' | 'succeeded' | 'failed' | 'cancelled' | 'incomplete' | 'unconfirmed';
export const RESULT_STATES = ['running', 'succeeded', 'failed', 'cancelled', 'incomplete', 'unconfirmed'] as const;

export type RequestResult =
  | { readonly state: 'running' }
  | { readonly state: 'unconfirmed'; readonly reason: string }
  | { readonly state: 'succeeded' | 'failed' | 'cancelled' | 'incomplete'; readonly basis: 'http' | 'protocol' | 'gateway' | 'transport'; readonly code?: string };

export type ContentPart =
  | { readonly type: 'text'; readonly group?: string; readonly text: string }
  | { readonly type: 'json'; readonly group?: string; readonly value: unknown; readonly nativeType?: string }
  | { readonly type: 'blob'; readonly group?: string; readonly ref: string; readonly mediaType: string };

export type ContentAvailability =
  | { readonly state: 'pending' | 'empty' }
  | { readonly state: 'available'; readonly ref: string }
  | { readonly state: 'unavailable'; readonly reason: string };

export interface ContentView {
  readonly capture: { readonly state: 'pending' | 'available' | 'empty'; readonly reason?: string } | { readonly state: 'unavailable'; readonly reason: string };
  readonly projection: 'complete' | 'partial';
  readonly contentRef: ContentAvailability;
  readonly nativeRef: ContentAvailability;
}

export type TransportOutcome = 'pending' | 'completed' | 'failed' | 'cancelled' | 'unknown';
export type TransportType = 'http' | 'websocket';
export type ProtocolOutcome = 'completed' | 'failed' | 'incomplete' | 'cancelled';

export interface RequestLogTransportFacts {
  readonly transportType: TransportType;
  readonly httpStatus: number | null;
  readonly outcome?: TransportOutcome;
  readonly observedAt?: number;
  readonly code?: string;
  readonly closeCode?: number;
  readonly delivery?: 'pending' | 'accepted' | 'failed' | 'cancelled';
}

export interface LogEntry {
  scope: RequestLogScope;
  id: number;
  changeId: number;
  requestId: string;
  accessId?: string;
  ownerId?: string;
  observationOwnerId?: string;
  transportType: TransportType | null;
  timestamp: number;
  duration: number;
  startedAt: number;
  settledAt?: number;
  observationEndedAt?: number;
  method: string;
  path: string;
  query?: string;
  routePath?: string;
  status: number | null;
  result: RequestResult;
  transport: RequestLogTransportFacts;
  input: ContentView;
  output: ContentView;
  upstream?: string;
  transformer?: string;
  transformedPath?: string;
  authSuccess?: boolean;
  authLevel?: string;
  errorMessage?: string;
  reqHeaderId?: string;
  respHeaderId?: string;
  originalReqHeaderId?: string;
  originalReqBodyId?: string;
  reqBodyId?: string;
  respBodyId?: string;
  processingSteps?: ProcessingStep[];
  observation?: 'active' | 'complete' | 'lost';
  requireTerminal?: boolean;
  protocol?: string;
  operation?: string;
  connectionId?: string;
  recordKind?: 'access' | 'operation' | 'attempt';
  operationId?: string;
  requestType?: 'final' | 'retry' | 'recovery';
  isFailoverAttempt?: boolean;
  parentRequestId?: string;
  attemptNumber?: number;
  attemptUpstream?: string;

  closeCode?: number;
}

export interface LogDiagnosticEntry {
  scope: RequestLogScope;
  id: number;
  diagnostic: true;
  requestId: string;
  timestamp: number;
  method: string;
  path: string;
  query?: string;
  routePath?: string;
  transformedPath?: string;
  status: number | null;
  duration: number;
  recordKind?: 'access' | 'operation' | 'attempt';
  accessId?: string;
  operationId?: string;
  transportType?: TransportType;
  upstream?: string;
  attemptUpstream?: string;
  attemptNumber?: number;
  parentRequestId?: string;
  reqBodyId?: string;
  respBodyId?: string;
  reqHeaderId?: string;
  respHeaderId?: string;
  originalReqBodyId?: string;
  originalReqHeaderId?: string;
  processingSteps?: ProcessingStep[];
  errorMessage?: string;
  protocol?: string;
  operation?: string;
  closeCode?: number;
  requestType?: 'final' | 'retry' | 'recovery';
  transportOutcome?: TransportOutcome;
  transportCode?: string;
  protocolOutcome?: ProtocolOutcome;
  protocolCode?: string;
}

export interface ChainEntry extends LogEntry {
  chainId: string;
  chainAttempts: number;
  chainDurationMs: number;
  chainStatus: number | null;
  chainStartTs: number;
  chainEndTs: number;
  hasRetry: boolean;
  chainUpstreams?: string[];
}

export interface ChainDetail {
  chain: ChainEntry;
  attempts: LogDiagnosticEntry[];
}

export interface ChainQueryResult {
  data: ChainEntry[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}

export interface LogQueryParams {
  scope?: RequestLogScope;
  page?: number;
  limit?: number;
  startTime?: number;
  endTime?: number;
  method?: string;
  path?: string;
  status?: number | number[];
  routePath?: string;
  upstream?: string;
  transformer?: string;
  resultState?: RequestResult['state'];
  transportOutcome?: TransportOutcome;
  transportType?: TransportType;
  searchTerm?: string;
  sortBy?: 'timestamp' | 'duration' | 'status';
  sortOrder?: 'asc' | 'desc';
  requestType?: 'final' | 'retry' | 'recovery';
  hasRetry?: boolean;
  chainStatusMin?: number;
  chainStatusMax?: number;
  minChainDurationMs?: number;
  maxChainDurationMs?: number;
}

export interface LogQueryResult {
  data: LogEntry[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}

/**
 * 查询日志列表
 */
export async function queryLogs(params: LogQueryParams = {}): Promise<LogQueryResult> {
  const queryParams = new URLSearchParams();

  Object.entries(params).forEach(([key, value]) => {
    if (value !== undefined && value !== null) {
      if (Array.isArray(value)) {
        value.forEach(v => queryParams.append(key, String(v)));
      } else {
        queryParams.append(key, String(value));
      }
    }
  });

  return api.get<LogQueryResult>(`/logs?${queryParams.toString()}`);
}

/**
 * 查询日志列表（chain 维度聚合）
 */
export async function queryChains(params: LogQueryParams = {}): Promise<ChainQueryResult> {
  const queryParams = new URLSearchParams();
  queryParams.append('groupBy', 'chain');

  Object.entries(params).forEach(([key, value]) => {
    if (value !== undefined && value !== null) {
      if (Array.isArray(value)) {
        value.forEach(v => queryParams.append(key, String(v)));
      } else {
        queryParams.append(key, String(value));
      }
    }
  });

  return api.get<ChainQueryResult>(`/logs?${queryParams.toString()}`);
}

/**
 * 获取 Chain 详情（chain meta + 所有 attempts）
 */
export async function getChainDetail(chainId: string): Promise<ChainDetail> {
  return api.get<ChainDetail>(`/logs/chain/${encodeURIComponent(chainId)}`);
}

/**
 * 根据 Request ID 获取单条日志（主记录或诊断记录）
 */
export async function getLogById(requestId: string): Promise<LogEntry | LogDiagnosticEntry> {
  return api.get<LogEntry | LogDiagnosticEntry>(`/logs/${encodeURIComponent(requestId)}`);
}

/**
 * 获取规范化 Input/Output 内容视图与部件
 */
export async function getContent(
  requestId: string,
  direction: 'input' | 'output',
): Promise<{
  requestId: string;
  direction: 'input' | 'output';
  view: ContentView;
  parts: ContentPart[];
  redaction?: RedactionEvidence;
}> {
  return api.get(`/logs/${encodeURIComponent(requestId)}/content/${direction}`);
}

/**
 * 导出日志
 */
export async function exportLogs(params: LogQueryParams = {}, format: 'json' | 'csv' = 'json'): Promise<Blob> {
  const queryParams = new URLSearchParams();
  queryParams.append('groupBy', 'chain');

  Object.entries(params).forEach(([key, value]) => {
    if (value !== undefined && value !== null) {
      if (Array.isArray(value)) value.forEach(v => queryParams.append(key, String(v)));
      else queryParams.append(key, String(value));
    }
  });

  queryParams.append('format', format);

  const headers = new Headers();
  const token = getToken();
  if (token) headers.set('Authorization', `Bearer ${token}`);
  const response = await fetch(`/api/logs/export?${queryParams.toString()}`, { credentials: 'same-origin', headers });

  if (!response.ok) {
    throw new Error('Failed to export logs');
  }

  return response.blob();
}

/**
 * 根据 Body ID 加载 body 内容（复用已有授权端点）
 */
export async function loadBodyById(bodyId: string): Promise<LoggedBody> {
  return api.get(`/logs/body/${encodeURIComponent(bodyId)}`);
}

/**
 * 根据 Header ID 加载 headers 内容
 */
export async function loadHeaderById(headerId: string): Promise<Record<string, string>> {
  return api.get<Record<string, string>>(`/logs/headers/${encodeURIComponent(headerId)}`);
}

/**
 * 清理配置接口
 */
export interface CleanupConfig {
  enabled: boolean;
  retentionDays: number;
  scheduleIntervalHours: number;
  isActive: boolean;
  retention_days?: number;
  schedule_interval_hours?: number;
  is_active?: boolean;
}

/**
 * 清理结果接口
 */
export interface CleanupResult {
  deletedSqliteRecords: number;
  deletedFileLogFiles: number;
  deletedBodyDirs: number;
  deletedBodyFiles: number;
  durationMs: number;
  deleted_sqlite_records?: number;
  deleted_file_log_files?: number;
  deleted_body_dirs?: number;
  deleted_body_files?: number;
  duration_ms?: number;
}

/**
 * 获取日志清理配置
 */
export async function getCleanupConfig(): Promise<CleanupConfig> {
  return api.get<CleanupConfig>('/logs/cleanup/config');
}

/**
 * 手动触发日志清理
 */
export async function triggerCleanup(): Promise<CleanupResult> {
  return api.post<CleanupResult>('/logs/cleanup', {});
}
