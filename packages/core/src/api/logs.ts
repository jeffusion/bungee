import { messageForLog, urlForLog } from '../logger/log-url';
import type { Database } from 'bun:sqlite';
import type { AccessLogEntry, AccessLogIdentity } from '../logger/access-log-writer';
import type { RequestLogRecord, RequestResult, RequestLogScope } from '../gateway/request-log-contracts';
import { emptyRequestCounts, emptyHttpCounts, emptyTransportCounts, type RequestCounts, type HttpStatusCounts, type TransportCounts, type TransportOutcome, type TransportType } from '../logger/transport-outcome';

export const RESULT_STATES = ['running','succeeded','failed','cancelled','incomplete','unconfirmed'] as const;
export interface LogQueryParams extends Pick<AccessLogIdentity,'recordKind'|'accessId'|'operationId'> {
  scope?: RequestLogScope;
  groupBy?: 'chain'; page?: number; limit?: number; startTime?: number; endTime?: number;
  method?: string; path?: string; status?: number | number[]; routePath?: string; upstream?: string;
  transformer?: string; resultState?: RequestResult['state']; transportOutcome?: TransportOutcome;
  transportType?: TransportType; searchTerm?: string; requestType?: 'final'|'retry'|'recovery';
  sortBy?: 'timestamp'|'duration'|'status'; sortOrder?: 'asc'|'desc'; hasRetry?: boolean;
  chainStatusMin?: number; chainStatusMax?: number; minChainDurationMs?: number; maxChainDurationMs?: number;
}
export interface LogEntry extends Omit<RequestLogRecord,'ownerId'>, Omit<AccessLogEntry, keyof RequestLogRecord | 'success'|'transportOutcome'|'transportCode'|'protocolOutcome'|'protocolCode'> {
  ownerId?:string;
  id: number; changeId: number; timestamp: number; duration: number; status: number | null;
}
export interface LogDiagnosticEntry extends AccessLogEntry { id: number; diagnostic: true }
export interface ChainEntry extends LogEntry {
  chainId: string; chainAttempts: number; chainDurationMs: number; chainStatus: number | null;
  chainStartTs: number; chainEndTs: number; hasRetry: boolean; chainUpstreams?: string[];
}
export interface LogQueryResult { data: LogEntry[]; total: number; page: number; limit: number; totalPages: number }
export interface ChainQueryResult extends Omit<LogQueryResult,'data'> { data: ChainEntry[] }
export interface ChainDetail { chain: ChainEntry; attempts: LogDiagnosticEntry[] }
export interface TimeSeriesStatsPoint {
  successRate: number | null; failureRate: number | null;
  timestamp: number; totalRequests: number; successRequests: number; failedRequests: number; avgResponseTime: number;
  requestCounts: RequestCounts; httpStatusCounts: HttpStatusCounts; transportCounts: TransportCounts;
}
export interface UpstreamOutcomeStats extends Omit<TimeSeriesStatsPoint,'timestamp'|'avgResponseTime'|'requestCounts'> {
  scope: RequestLogScope;
  unit: 'attempt';
  upstream: string; count: number; percentage: number; cancelledRequests: number; pendingAttempts: number;
  status2xx: number; status3xx: number; status4xx: number; status5xx: number; statusOther: number; failed2xx: number;
}
export interface RouteUpstreamAttemptStats {
  routePath: string;
  upstream: string;
  totalAttempts: number;
  successAttempts: number;
  failedAttempts: number;
  cancelledAttempts: number;
  pendingAttempts: number;
  successRate: number | null;
  failureRate: number | null;
}
export interface RouteUpstreamAttemptsSnapshot {
  rows: RouteUpstreamAttemptStats[];
  truncated: boolean;
  limit: number;
  unattributedAttempts: number;
}
export interface TopologyEdgeStatsRow {
  fromId: string;
  toId: string;
  edgeKind: 'client_route' | 'route_route' | 'route_service' | 'service_service' | 'route_endpoint' | 'service_endpoint';
  pluginName: string;
  totalCount: number;
  successCount: number;
  failedCount: number;
  cancelledCount: number;
  avgDurationMs: number;
  failureRate: number | null;
  lastSeenAt: number;
}
export interface TopologyEdgeStatsSnapshot {
  rows: TopologyEdgeStatsRow[];
  truncated: boolean;
  limit: number;
}

export interface DashboardStats extends Omit<TimeSeriesStatsPoint,'timestamp'> {
  timeSeries: TimeSeriesStatsPoint[];
  upstreams: UpstreamOutcomeStats[];
  connectionCounts: RequestCounts;
  totalConnections: number;
  connectionUpstreams: UpstreamOutcomeStats[];
  routeUpstreams: RouteUpstreamAttemptsSnapshot;
  topologyEdges: TopologyEdgeStatsSnapshot;
}
export type StatsHistoryInterval = '10s'|'1m'|'5m';
const transportSql = "json_extract(record_json,'$.transport.outcome')";
const statusSql = "json_extract(record_json,'$.transport.httpStatus')";
const attemptLinks = ['access_id', 'operation_id', 'parent_request_id'];
function attemptIds(scope: string, requestId: string): string {
  // Give each identity lookup its own index search and count an attempt only once.
  return attemptLinks.map(link => `SELECT linked.id FROM access_logs AS linked WHERE linked.main_request=0 AND linked.record_kind='attempt'
    AND linked.scope=${scope} AND linked.${link}=${requestId}`).join(' UNION ');
}
const relatedAttempts = `id IN (${attemptIds('?1', '?2')})`;
const matchingAttempts = `id IN (${attemptIds('access_logs.scope', 'access_logs.request_id')})`;

function orderBy(params: LogQueryParams): string {
  const sort = params.sortBy ?? 'timestamp', order = params.sortOrder ?? 'desc';
  if (!['timestamp','duration','status'].includes(sort) || !['asc','desc'].includes(order)) throw new Error('Invalid sorting');
  return `${sort} ${order},id ${order}`;
}

function csvCell(value: string | number | boolean | null | undefined): string {
  const safe = typeof value === 'string' && /^(?:\s*[=+@-]|[\t\r\n])/.test(value) ? `'${value}` : value;
  return '"' + String(safe ?? '').replaceAll('"', '""') + '"';
}

const summarySql = `COUNT(*) AS total, AVG(duration) AS duration,
  ${RESULT_STATES.map(state => `SUM(result_state='${state}') AS ${state}`).join(',')},
  ${[2,3,4,5].map(n => `SUM(transport_type='http' AND ${statusSql}>=${n*100} AND ${statusSql}<${(n+1)*100}) AS status${n}xx`).join(',')},
   SUM(transport_type='http' AND ${statusSql}>=100 AND ${statusSql}<200) AS statusOther,
  ${['pending','completed','failed','cancelled','unknown'].map(state => `SUM(transport_type='http' AND ${transportSql}='${state}') AS transport_${state}`).join(',')}`;

/** Queries consume only the reducer's projection; they never adjudicate a result. */
export class LogQueryService {
  constructor(private readonly db: Database) {
    try { db.query('SELECT record_json,result_state,main_request,scope,revision FROM access_logs LIMIT 0').all(); }
    catch { throw new Error('access_schema_unavailable'); }
  }
  private where(params: LogQueryParams): { sql: string; values: any[] } {
    if ((params.startTime !== undefined && !Number.isInteger(params.startTime)) || (params.endTime !== undefined && !Number.isInteger(params.endTime))
      || (params.startTime !== undefined && params.endTime !== undefined && params.startTime > params.endTime)) throw new Error('Invalid stats time range');
    const clauses = ['main_request=1']; const values: any[] = [];
    if(params.scope!==undefined && !['request','connection'].includes(params.scope)) throw new Error('Invalid scope');
    const add = (sql: string, value: any) => { if (value !== undefined) { clauses.push(sql); values.push(value); } };
    add('timestamp>=?',params.startTime); add('timestamp<?',params.endTime);
    add('scope=?',params.scope);
    add('method=?',params.method); add('path LIKE ?',params.path === undefined ? undefined : `%${params.path}%`);
    add('route_path=?',params.routePath); add('upstream=?',params.upstream); add('transformer=?',params.transformer);
    if (params.resultState !== undefined && !RESULT_STATES.includes(params.resultState)) throw new Error('Invalid resultState');
    add('result_state=?',params.resultState); add('transport_type=?',params.transportType);
    add(`${transportSql}=?`,params.transportOutcome); add('record_kind=?',params.recordKind);
    add('access_id=?',params.accessId); add('operation_id=?',params.operationId);
    if (params.requestType === 'retry' || params.requestType === 'recovery') {
      add(`EXISTS(SELECT 1 FROM access_logs AS attempt WHERE ${matchingAttempts} AND attempt.request_type=?)`,params.requestType);
    } else add('request_type=?',params.requestType);
    if (params.status !== undefined) {
      const statuses = Array.isArray(params.status) ? params.status : [params.status];
      if (!statuses.length || statuses.some(status=>!Number.isInteger(status)||status<100||status>599)) throw new Error('Invalid HTTP status');
      clauses.push(`${statusSql} IN (${statuses.map(()=>'?').join(',')})`); values.push(...statuses);
    }
    if (params.searchTerm) { clauses.push('(path LIKE ? OR error_message LIKE ?)'); values.push(`%${params.searchTerm}%`,`%${params.searchTerm}%`); }
    add(`${statusSql}>=?`,params.chainStatusMin); add(`${statusSql}<=?`,params.chainStatusMax);
    add('duration>=?',params.minChainDurationMs); add('duration<=?',params.maxChainDurationMs);
    if (params.hasRetry !== undefined) clauses.push(`${params.hasRetry ? '' : 'NOT '}EXISTS(SELECT 1 FROM access_logs AS attempt WHERE ${matchingAttempts} AND attempt.attempt_number>1)`);
    return { sql: clauses.join(' AND '), values };
  }
  private map(row: any): LogEntry {
    if (!row.record_json) throw new Error('request_log_diagnostic_has_no_record');
    const record: Omit<LogEntry,'id'|'changeId'|'timestamp'|'duration'|'status'> = JSON.parse(row.record_json);
    return { ...record, revision: row.revision, id: row.id, changeId: row.change_id, timestamp: row.timestamp, duration: row.duration, status: record.transport.httpStatus,
      recordKind: row.record_kind ?? undefined, operationId: row.operation_id ?? undefined,
      upstream: row.upstream ?? undefined, transformer: row.transformer ?? undefined, transformedPath: row.transformed_path ?? undefined,
      processingSteps: row.processing_steps ? JSON.parse(row.processing_steps) : undefined,
      authSuccess: record.authSuccess, authLevel: row.auth_level ?? undefined, errorMessage: row.error_message ?? undefined,
      reqBodyId: row.req_body_id ?? undefined, respBodyId: row.resp_body_id ?? undefined,
      reqHeaderId: row.req_header_id ?? undefined, respHeaderId: row.resp_header_id ?? undefined,
      originalReqHeaderId: row.original_req_header_id ?? undefined, originalReqBodyId: row.original_req_body_id ?? undefined,
      requestType: row.request_type ?? undefined, parentRequestId: row.parent_request_id ?? undefined,
      attemptNumber: row.attempt_number ?? undefined, attemptUpstream: row.attempt_upstream ?? undefined,
      isFailoverAttempt: row.is_failover_attempt === 1 };
  }
  private diagnostic(row: any): LogDiagnosticEntry {
    return { id: row.id, scope: row.scope, revision: row.revision, diagnostic: true, requestId: row.request_id, timestamp: row.timestamp,
      method: row.method, path: row.path, status: row.status,
      query: row.query ?? undefined, routePath: row.route_path ?? undefined, transformedPath: row.transformed_path ?? undefined,
      duration: row.duration, recordKind: row.record_kind ?? undefined, accessId: row.access_id ?? undefined,
      operationId: row.operation_id ?? undefined, transportType: row.transport_type ?? undefined,
      upstream: row.upstream ?? undefined, attemptUpstream: row.attempt_upstream ?? undefined,
      attemptNumber: row.attempt_number ?? undefined, parentRequestId: row.parent_request_id ?? undefined,
      reqBodyId: row.req_body_id ?? undefined, respBodyId: row.resp_body_id ?? undefined,
      reqHeaderId: row.req_header_id ?? undefined, respHeaderId: row.resp_header_id ?? undefined,
      originalReqBodyId: row.original_req_body_id ?? undefined, originalReqHeaderId: row.original_req_header_id ?? undefined,
      processingSteps: row.processing_steps ? JSON.parse(row.processing_steps) : undefined,
      errorMessage: row.error_message ?? undefined, protocol: row.protocol ?? undefined, operation: row.operation ?? undefined,
      closeCode: row.close_code ?? undefined, requestType: row.request_type ?? undefined,
      transportOutcome: row.transport_outcome ?? undefined, transportCode: row.transport_code ?? undefined,
      protocolOutcome: row.protocol_outcome ?? undefined, protocolCode: row.protocol_code ?? undefined };
  }
  async query(params: LogQueryParams = {}): Promise<LogQueryResult> {
    const { sql, values } = this.where(params);
    const page = params.page ?? 1, limit = params.limit ?? 50;
    if (!Number.isSafeInteger(page) || page<1 || !Number.isSafeInteger(limit) || limit<1) throw new Error('Invalid pagination');
    const order = orderBy(params);
    const total = (this.db.query(`SELECT COUNT(*) AS n FROM access_logs WHERE ${sql}`).get(...values) as any).n;
    const rows = this.db.query(`SELECT * FROM access_logs WHERE ${sql} ORDER BY ${order} LIMIT ? OFFSET ?`).all(...values,limit,(page-1)*limit);
    return { data: rows.map(row=>this.map(row)), total, page, limit, totalPages: Math.ceil(total/limit) };
  }
  async getById(requestId: string): Promise<LogEntry | LogDiagnosticEntry | null> {
    const row = this.db.query<any,[string]>('SELECT * FROM access_logs WHERE request_id=?').get(requestId);
    return row ? row.main_request ? this.map(row) : this.diagnostic(row) : null;
  }
  getLatestLogId(): number { return (this.db.query('SELECT value FROM request_log_cursor WHERE singleton=1').get() as any).value; }
  async querySince(id: number): Promise<LogEntry[]> { return this.db.query('SELECT * FROM access_logs WHERE change_id>? AND main_request=1 ORDER BY change_id').all(id).map(row=>this.map(row)); }
  private chain(entry: LogEntry): ChainEntry {
    const row = this.db.query<{n:number;retry:number|null},[RequestLogScope,string]>(`SELECT COUNT(*) AS n,MAX(attempt_number)>1 AS retry
      FROM access_logs WHERE ${relatedAttempts}`).get(entry.scope,entry.requestId)!;
    return { ...entry, chainId: entry.requestId, chainAttempts: row.n, chainDurationMs: entry.duration,
      chainStatus: entry.status, chainStartTs: entry.startedAt, chainEndTs: entry.settledAt ?? entry.startedAt+entry.duration, hasRetry: !!row.retry };
  }
  async queryChains(params: LogQueryParams = {}): Promise<ChainQueryResult> { const result = await this.query(params); return { ...result,data: result.data.map(entry=>this.chain(entry)) }; }
  async getChainDetail(chainId: string): Promise<ChainDetail | null> {
    const entry = await this.getById(chainId); if (!entry || 'diagnostic' in entry) return null;
    const attempts = this.db.query(`SELECT * FROM access_logs WHERE ${relatedAttempts} ORDER BY timestamp,id`).all(entry.scope,chainId);
    return { chain: this.chain(entry), attempts: attempts.map(row=>this.diagnostic(row)) };
  }
  async getChainUpstreams(chainId: string): Promise<Array<{ target: string; firstAttempt: number; firstTs: number; count: number }>> {
    const entry=await this.getById(chainId); if(!entry || 'diagnostic' in entry)return [];
    return this.db.query(`SELECT upstream AS target,MIN(attempt_number) AS firstAttempt,MIN(timestamp) AS firstTs,COUNT(*) AS count
      FROM access_logs WHERE ${relatedAttempts} AND upstream IS NOT NULL GROUP BY upstream`).all(entry.scope,chainId) as any;
  }
  async *streamLogs(pollInterval = 1000): AsyncGenerator<LogEntry> {
    let id = this.getLatestLogId(); while (true) { for (const row of await this.querySince(id)) { id=row.changeId; yield row; } await Bun.sleep(pollInterval); }
  }
  async exportLogs(params: LogQueryParams = {}, format: 'json'|'csv' = 'json'): Promise<string> {
    const { sql,values } = this.where(params);
    const entries = this.db.query(`SELECT * FROM access_logs WHERE ${sql} ORDER BY ${orderBy(params)}`).all(...values).map(row=>this.map(row));
    const data: (LogEntry | ChainEntry)[] = params.groupBy === 'chain' ? entries.map(entry=>this.chain(entry)) : entries;
    if (format==='json') return JSON.stringify(data);
    const fields = ['requestId','scope','timestamp','transportType','method','path','status','duration',
      'routePath','upstream','transformer','authSuccess','authLevel','errorMessage','requestType',
      'resultState','resultBasis','resultCode','resultReason','transportOutcome','transportCode','delivery','closeCode',
      'recordKind','accessId','operationId','protocol','operation','observation','inputCapture','outputCapture'];
    if (params.groupBy === 'chain') fields.push('chainId','chainAttempts','chainStatus','chainDurationMs','hasRetry');
    const lines = data.map(row => {
      const { result, transport } = row;
      const cells = [row.requestId,row.scope,new Date(row.timestamp).toJSON(),row.transportType,row.method,row.path,
        row.status,row.duration,row.routePath && urlForLog(row.routePath),row.upstream && urlForLog(row.upstream),row.transformer,
        row.authSuccess,row.authLevel,row.errorMessage && messageForLog(row.errorMessage),row.requestType,
        result.state,'basis' in result ? result.basis : undefined,'code' in result ? result.code : undefined,
        'reason' in result ? result.reason : undefined,transport.transportType === 'http' ? transport.outcome : undefined,transport.code,
        transport.transportType === 'websocket' ? transport.delivery : undefined,transport.transportType === 'websocket' ? transport.closeCode : undefined,
        row.recordKind,row.accessId,row.operationId,row.protocol,row.operation,row.observation,row.input.capture.state,row.output.capture.state];
      if ('chainId' in row) cells.push(row.chainId,row.chainAttempts,row.chainStatus,row.chainDurationMs,row.hasRetry);
      return cells.map(csvCell).join(',');
    });
    return [fields.join(','),...lines].join('\n');
  }
  private summary(row: any, timestamp = 0): TimeSeriesStatsPoint {
    const requestCounts = emptyRequestCounts(), httpStatusCounts = emptyHttpCounts(), transportCounts = emptyTransportCounts();
    for (const state of RESULT_STATES) requestCounts[state]=row[state] ?? 0;
    for (const key of Object.keys(httpStatusCounts) as (keyof HttpStatusCounts)[]) httpStatusCounts[key]=row[key] ?? 0;
    for (const key of Object.keys(transportCounts) as (keyof TransportCounts)[]) transportCounts[key]=row['transport_'+key] ?? 0;
    const eligible = requestCounts.succeeded + requestCounts.failed + requestCounts.incomplete + requestCounts.unconfirmed;
    return { timestamp,totalRequests: row.total ?? 0,successRequests: requestCounts.succeeded,failedRequests: requestCounts.failed,
      successRate:eligible?requestCounts.succeeded/eligible*100:null,failureRate:eligible?requestCounts.failed/eligible*100:null,
      avgResponseTime: row.duration ?? 0,requestCounts,httpStatusCounts,transportCounts };
  }
  async getStats(startTime?: number,endTime?: number): Promise<Omit<TimeSeriesStatsPoint,'timestamp'>> {
    return this.queryStats(startTime,endTime);
  }
  private queryStats(startTime?: number,endTime?: number,scope:RequestLogScope='request'): Omit<TimeSeriesStatsPoint,'timestamp'> {
    const { sql,values }=this.where({startTime,endTime,scope});
    const {timestamp,...stats}=this.summary(this.db.query(`SELECT ${summarySql} FROM access_logs WHERE ${sql}`).get(...values)); return stats;
  }
  async getChainCount(startTime: number,endTime: number): Promise<number> { return (await this.getStats(startTime,endTime)).totalRequests; }
  async getTimeSeriesStats(startTime: number,endTime: number,interval: 'minute'|'30min'|'hour'|'day'='minute'): Promise<TimeSeriesStatsPoint[]> {
    return this.queryTimeSeriesStats(startTime,endTime,interval);
  }
  private queryTimeSeriesStats(startTime: number,endTime: number,interval: 'minute'|'30min'|'hour'|'day'): TimeSeriesStatsPoint[] {
    const size = {minute:60000,'30min':1800000,hour:3600000,day:86400000}[interval];
    if (!size || !Number.isInteger(startTime) || !Number.isInteger(endTime) || startTime>endTime) throw new Error('Invalid stats range');
    const rows=this.db.query(`SELECT CAST(timestamp/${size} AS INTEGER)*${size} AS bucket,${summarySql} FROM access_logs WHERE main_request=1 AND scope='request' AND timestamp>=? AND timestamp<? GROUP BY bucket`).all(startTime,endTime) as any[];
    const buckets=new Map(rows.map(row=>[row.bucket,this.summary(row,row.bucket)])); const result=[];
    for (let time=Math.floor(startTime/size)*size;time<endTime;time+=size) result.push(buckets.get(time) ?? this.summary({},time)); return result;
  }
  async getCumulativeHistory(startTime: number,endTime: number,interval: StatsHistoryInterval): Promise<Array<{timestamp:number;requests:number;errors:number;responseTime:number}>> {
    const size={'10s':10000,'1m':60000,'5m':300000}[interval];
    if (!size || !Number.isSafeInteger(startTime) || !Number.isSafeInteger(endTime)
      || endTime-startTime!==3600000 || startTime%size || endTime%size) throw new Error('Invalid stats history range');
    const rows = this.db.query<{bucket:number;requests:number;errors:number|null;duration:number},[number,number,number]>(`
      SELECT CAST((timestamp-?1)/?3 AS INTEGER) AS bucket,COUNT(*) AS requests,
        SUM(result_state='failed') AS errors,TOTAL(duration) AS duration
      FROM access_logs WHERE scope='request' AND main_request=1 AND timestamp>=?1 AND timestamp<?2
      GROUP BY bucket ORDER BY bucket`).all(startTime,endTime,size);
    const result = [];
    let requests = 0, errors = 0, duration = 0, next = 0;
    for (let bucket = 0; bucket < (endTime-startTime)/size; bucket++) {
      const row = rows[next];
      if (row?.bucket === bucket) {
        requests += row.requests;
        errors += row.errors ?? 0;
        duration += row.duration;
        next++;
      }
      result.push({timestamp:startTime+(bucket+1)*size,requests,errors,responseTime:requests ? duration/requests : 0});
    }
    return result;
  }
  private attemptOutcomeSql(scope: RequestLogScope): string {
    // Classify upstream executions independently of logical request results.
    const failedSql = scope === 'connection'
      ? "transport_outcome='failed' OR status>=400"
      : "transport_outcome='failed' OR (transport_type='http' AND status>=400) OR protocol_outcome='failed'";
    const succeededSql = scope === 'connection'
      ? "transport_type='websocket' AND transport_outcome='completed' AND status=101"
      : `(
          transport_type='http' AND status>=200 AND status<400 AND (
            (protocol_outcome IS NULL AND transport_outcome='completed') OR
            (protocol_outcome='completed' AND transport_outcome IN ('completed','cancelled'))
          )
        ) OR (
          transport_type='websocket' AND protocol_outcome='completed' AND
          COALESCE(transport_outcome,'unknown') NOT IN ('failed','cancelled','pending')
        )`;
    const cancelledSql = scope === 'connection'
      ? "transport_outcome='cancelled'"
      : "transport_outcome='cancelled' OR protocol_outcome='cancelled'";
    return `CASE
      WHEN ${failedSql} THEN 'failed'
      WHEN ${succeededSql} THEN 'succeeded'
      WHEN ${cancelledSql} THEN 'cancelled'
      WHEN transport_outcome='pending' THEN 'pending'
      ELSE 'other'
    END`;
  }
  private upstreams(startTime: number,endTime: number,scope:RequestLogScope='request'): UpstreamOutcomeStats[] {
    const rows=this.db.query(`SELECT target,COUNT(*) AS total,
       SUM(attempt_outcome='succeeded') AS succeeded,
       SUM(attempt_outcome='failed') AS failed,
       SUM(attempt_outcome='cancelled') AS cancelled_attempts,
       SUM(attempt_outcome='pending') AS pending_attempts,
      ${[2,3,4,5].map(n=>`SUM(transport_type='http' AND status>=${n*100} AND status<${(n+1)*100}) AS status${n}xx`).join(',')},
       SUM(transport_type='http' AND status>=100 AND status<200) AS statusOther,
      ${['pending','completed','failed','cancelled','unknown'].map(state=>`SUM(COALESCE(transport_outcome,'unknown')='${state}') AS transport_${state}`).join(',')},
      SUM(transport_type='http' AND status BETWEEN 200 AND 299 AND transport_outcome='failed') AS failed2xx
       FROM (
         SELECT COALESCE(attempt_upstream,upstream) AS target, transport_type, status, transport_outcome,
           ${this.attemptOutcomeSql(scope)} AS attempt_outcome
         FROM access_logs WHERE main_request=0 AND record_kind='attempt' AND scope=? AND timestamp>=? AND timestamp<?
           AND COALESCE(attempt_upstream,upstream) IS NOT NULL
       ) GROUP BY target ORDER BY total DESC,target`).all(scope,startTime,endTime) as any[];
    const total=rows.reduce((n,row)=>n+row.total,0);
    return rows.map(row=>{
      const {timestamp,avgResponseTime,requestCounts,...stats}=this.summary(row);
      const cancelledRequests = row.cancelled_attempts;
      const eligible = stats.totalRequests - cancelledRequests - row.pending_attempts;
      return {...stats,scope,unit:'attempt',upstream:row.target,count:stats.totalRequests,cancelledRequests,pendingAttempts:row.pending_attempts,
        percentage:total ? stats.totalRequests/total*100 : 0,successRate:eligible ? stats.successRequests/eligible*100 : null,
        failureRate:eligible ? stats.failedRequests/eligible*100 : null,...stats.httpStatusCounts,failed2xx:row.failed2xx ?? 0};
    });
  }
  async getRouteUpstreamAttempts(startTime: number, endTime: number, limit = 500): Promise<RouteUpstreamAttemptsSnapshot> {
    return this.db.transaction(() => this.queryRouteUpstreamAttempts(startTime, endTime, limit))();
  }
  private queryRouteUpstreamAttempts(startTime: number, endTime: number, limit: number): RouteUpstreamAttemptsSnapshot {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit === Number.MAX_SAFE_INTEGER) throw new Error('Invalid route upstream limit');
    const condition = `main_request=0 AND record_kind='attempt' AND scope='request' AND timestamp>=? AND timestamp<?
      AND COALESCE(attempt_upstream,upstream) IS NOT NULL`;
    const source = this.db.query<{
      route_path: string; target: string; total: number; succeeded: number; failed: number;
      cancelled_attempts: number; pending_attempts: number;
    }, [number, number, number]>(`
      SELECT route_path, target, COUNT(*) AS total,
        SUM(attempt_outcome='succeeded') AS succeeded, SUM(attempt_outcome='failed') AS failed,
        SUM(attempt_outcome='cancelled') AS cancelled_attempts, SUM(attempt_outcome='pending') AS pending_attempts
      FROM (
        SELECT route_path, COALESCE(attempt_upstream,upstream) AS target, ${this.attemptOutcomeSql('request')} AS attempt_outcome
        FROM access_logs WHERE ${condition} AND route_path IS NOT NULL AND route_path != ''
      ) GROUP BY route_path, target ORDER BY total DESC, route_path, target LIMIT ?
    `).all(startTime, endTime, limit + 1);
    const { n: unattributedAttempts } = this.db.query<{ n: number }, [number, number]>(`
      SELECT COUNT(*) AS n FROM access_logs WHERE ${condition} AND (route_path IS NULL OR route_path = '')
    `).get(startTime, endTime)!;
    const rows = source.slice(0, limit).map(row => {
      const eligible = row.total - row.cancelled_attempts - row.pending_attempts;
      return {
        routePath: row.route_path, upstream: row.target, totalAttempts: row.total,
        successAttempts: row.succeeded, failedAttempts: row.failed,
        cancelledAttempts: row.cancelled_attempts, pendingAttempts: row.pending_attempts,
        successRate: eligible ? row.succeeded / eligible * 100 : null,
        failureRate: eligible ? row.failed / eligible * 100 : null,
      };
    });
    return { rows, truncated: source.length > limit, limit, unattributedAttempts };
  }
  private queryTopologyEdgeStats(startTime: number, endTime: number, limit = 1000): TopologyEdgeStatsSnapshot {
    const startBucket = Math.floor(startTime / 60_000) * 60_000;
    const endBucket = Math.floor(endTime / 60_000) * 60_000;
    let source: Array<{
      from_id: string; to_id: string; edge_kind: TopologyEdgeStatsRow['edgeKind']; plugin_name: string;
      total_count: number; success_count: number; failed_count: number; cancelled_count: number;
      total_duration_ms: number; last_seen_at: number;
    }>;
    try {
      source = this.db.query<typeof source[number], [number, number, number]>(`
        SELECT from_id, to_id, edge_kind, plugin_name,
          SUM(total_count) AS total_count,
          SUM(success_count) AS success_count,
          SUM(failed_count) AS failed_count,
          SUM(cancelled_count) AS cancelled_count,
          SUM(total_duration_ms) AS total_duration_ms,
          MAX(last_seen_at) AS last_seen_at
        FROM topology_edge_stats
        WHERE bucket_ts >= ? AND bucket_ts <= ?
        GROUP BY from_id, to_id, edge_kind, plugin_name
        ORDER BY last_seen_at DESC, total_count DESC, from_id, to_id
        LIMIT ?
      `).all(startBucket, endBucket, limit + 1);
    } catch {
      return { rows: [], truncated: false, limit };
    }
    const rows: TopologyEdgeStatsRow[] = source.slice(0, limit).map(row => {
      const eligible = row.total_count - row.cancelled_count;
      return {
        fromId: row.from_id,
        toId: row.to_id,
        edgeKind: row.edge_kind,
        pluginName: row.plugin_name,
        totalCount: row.total_count,
        successCount: row.success_count,
        failedCount: row.failed_count,
        cancelledCount: row.cancelled_count,
        avgDurationMs: row.total_count > 0 ? Math.round(row.total_duration_ms / row.total_count) : 0,
        failureRate: eligible > 0 ? row.failed_count / eligible * 100 : null,
        lastSeenAt: row.last_seen_at,
      };
    });
    return { rows, truncated: source.length > limit, limit };
  }
  async getDashboardStats(startTime:number,endTime:number,interval:'minute'|'30min'|'hour'|'day'):Promise<DashboardStats> {
    return this.db.transaction(()=>{
      const connections=this.queryStats(startTime,endTime,'connection');
      return {timeSeries:this.queryTimeSeriesStats(startTime,endTime,interval),upstreams:this.upstreams(startTime,endTime),
        ...this.queryStats(startTime,endTime),connectionCounts:connections.requestCounts,totalConnections:connections.totalRequests,
        connectionUpstreams:this.upstreams(startTime,endTime,'connection'),
         routeUpstreams:this.queryRouteUpstreamAttempts(startTime,endTime,500),
         topologyEdges:this.queryTopologyEdgeStats(startTime,endTime,1000)};
    })();
  }
  async getUpstreamDistribution(startTime:number,endTime:number,limit=10) { return this.upstreams(startTime,endTime).slice(0,limit).map(({upstream,count,percentage})=>({upstream,count,percentage})); }
  async getUpstreamFailureStats(startTime:number,endTime:number,limit=10): Promise<UpstreamOutcomeStats[]> { return this.upstreams(startTime,endTime).sort((a,b)=>(b.failureRate??-1)-(a.failureRate??-1)).slice(0,limit); }
  async getUnifiedUpstreamStats(startTime:number,endTime:number,type:'all'|'success'|'failure'='all',limit=10): Promise<UpstreamOutcomeStats[]> {
    const rows=this.upstreams(startTime,endTime); const count=(row:UpstreamOutcomeStats)=>type==='success'?row.successRequests:type==='failure'?row.failedRequests:row.totalRequests;
    const total=rows.reduce((n,row)=>n+count(row),0); return rows.filter(row=>count(row)>0).sort((a,b)=>count(b)-count(a)).slice(0,limit).map(row=>({...row,count:count(row),percentage:total?count(row)/total*100:0}));
  }
  async getUpstreamStatusCodeStats(startTime:number,endTime:number,limit=10): Promise<UpstreamOutcomeStats[]> { return this.upstreams(startTime,endTime).slice(0,limit); }
}
