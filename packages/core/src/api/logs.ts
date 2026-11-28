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
  upstream: string; count: number; percentage: number;
  status2xx: number; status3xx: number; status4xx: number; status5xx: number; statusOther: number; failed2xx: number;
}
export interface DashboardStats extends Omit<TimeSeriesStatsPoint,'timestamp'> {
  timeSeries: TimeSeriesStatsPoint[];
  upstreams: UpstreamOutcomeStats[];
  connectionCounts: RequestCounts;
  totalConnections: number;
  connectionUpstreams: UpstreamOutcomeStats[];
}
export type StatsHistoryInterval = '10s'|'1m'|'5m';
const transportSql = "json_extract(record_json,'$.transport.outcome')";
const statusSql = "json_extract(record_json,'$.transport.httpStatus')";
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
      add(`EXISTS(SELECT 1 FROM access_logs a WHERE a.main_request=0 AND a.record_kind='attempt'
        AND a.scope=access_logs.scope AND a.request_type=?
        AND (a.access_id=access_logs.request_id OR a.operation_id=access_logs.request_id OR a.parent_request_id=access_logs.request_id))`,params.requestType);
    } else add('request_type=?',params.requestType);
    if (params.status !== undefined) {
      const statuses = Array.isArray(params.status) ? params.status : [params.status];
      if (!statuses.length || statuses.some(status=>!Number.isInteger(status)||status<100||status>599)) throw new Error('Invalid HTTP status');
      clauses.push(`${statusSql} IN (${statuses.map(()=>'?').join(',')})`); values.push(...statuses);
    }
    if (params.searchTerm) { clauses.push('(path LIKE ? OR error_message LIKE ?)'); values.push(`%${params.searchTerm}%`,`%${params.searchTerm}%`); }
    add(`${statusSql}>=?`,params.chainStatusMin); add(`${statusSql}<=?`,params.chainStatusMax);
    add('duration>=?',params.minChainDurationMs); add('duration<=?',params.maxChainDurationMs);
    if (params.hasRetry !== undefined) clauses.push(`${params.hasRetry ? '' : 'NOT '}EXISTS(SELECT 1 FROM access_logs a WHERE a.main_request=0 AND a.scope=access_logs.scope AND a.attempt_number>1 AND (a.access_id=access_logs.request_id OR a.operation_id=access_logs.request_id))`);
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
    const sort = params.sortBy ?? 'timestamp', order = params.sortOrder ?? 'desc';
    if (!['timestamp','duration','status'].includes(sort) || !['asc','desc'].includes(order)) throw new Error('Invalid sorting');
    const total = (this.db.query(`SELECT COUNT(*) AS n FROM access_logs WHERE ${sql}`).get(...values) as any).n;
    const rows = this.db.query(`SELECT * FROM access_logs WHERE ${sql} ORDER BY ${sort} ${order},id ${order} LIMIT ? OFFSET ?`).all(...values,limit,(page-1)*limit);
    return { data: rows.map(row=>this.map(row)), total, page, limit, totalPages: Math.ceil(total/limit) };
  }
  async getById(requestId: string): Promise<LogEntry | LogDiagnosticEntry | null> {
    const row = this.db.query<any,[string]>('SELECT * FROM access_logs WHERE request_id=?').get(requestId);
    return row ? row.main_request ? this.map(row) : this.diagnostic(row) : null;
  }
  getLatestLogId(): number { return (this.db.query('SELECT value FROM request_log_cursor WHERE singleton=1').get() as any).value; }
  async querySince(id: number): Promise<LogEntry[]> { return this.db.query('SELECT * FROM access_logs WHERE change_id>? AND main_request=1 ORDER BY change_id').all(id).map(row=>this.map(row)); }
  private chain(entry: LogEntry): ChainEntry {
    const row = this.db.query(`SELECT COUNT(*) AS n,MAX(COALESCE(attempt_number,1))>1 AS retry FROM access_logs
      WHERE main_request=0 AND scope=? AND (access_id=? OR operation_id=? OR parent_request_id=?)`).get(entry.scope,entry.requestId,entry.requestId,entry.requestId) as any;
    return { ...entry, chainId: entry.requestId, chainAttempts: row.n, chainDurationMs: entry.duration,
      chainStatus: entry.status, chainStartTs: entry.startedAt, chainEndTs: entry.settledAt ?? entry.startedAt+entry.duration, hasRetry: !!row.retry };
  }
  async queryChains(params: LogQueryParams = {}): Promise<ChainQueryResult> { const result = await this.query(params); return { ...result,data: result.data.map(entry=>this.chain(entry)) }; }
  async getChainDetail(chainId: string): Promise<ChainDetail | null> {
    const entry = await this.getById(chainId); if (!entry || 'diagnostic' in entry) return null;
    const attempts = this.db.query('SELECT * FROM access_logs WHERE main_request=0 AND scope=? AND (access_id=? OR operation_id=? OR parent_request_id=?) ORDER BY timestamp,id').all(entry.scope,chainId,chainId,chainId);
    return { chain: this.chain(entry), attempts: attempts.map(row=>this.diagnostic(row)) };
  }
  async getChainUpstreams(chainId: string): Promise<Array<{ target: string; firstAttempt: number; firstTs: number; count: number }>> {
    const entry=await this.getById(chainId); if(!entry || 'diagnostic' in entry)return [];
    return this.db.query(`SELECT upstream AS target,MIN(attempt_number) AS firstAttempt,MIN(timestamp) AS firstTs,COUNT(*) AS count
      FROM access_logs WHERE main_request=0 AND scope=? AND (access_id=? OR operation_id=? OR parent_request_id=?) AND upstream IS NOT NULL GROUP BY upstream`).all(entry.scope,chainId,chainId,chainId) as any;
  }
  async *streamLogs(pollInterval = 1000): AsyncGenerator<LogEntry> {
    let id = this.getLatestLogId(); while (true) { for (const row of await this.querySince(id)) { id=row.changeId; yield row; } await Bun.sleep(pollInterval); }
  }
  async exportLogs(params: LogQueryParams = {}, format: 'json'|'csv' = 'json'): Promise<string> {
    const { sql,values } = this.where(params);
    const entries = this.db.query(`SELECT * FROM access_logs WHERE ${sql} ORDER BY timestamp,id`).all(...values).map(row=>this.map(row));
    const data = params.groupBy === 'chain' ? entries.map(entry=>this.chain(entry)) : entries;
    if (format==='json') return JSON.stringify(data);
    const fields = ['requestId','scope','timestamp','method','path','status','duration','result','transport','input','output'] as const;
    const cell = (value: unknown) => '"'+String(typeof value==='object' ? JSON.stringify(value) : value ?? '').replaceAll('"','""')+'"';
    return [fields.join(','),...data.map(row=>fields.map(field=>cell(row[field])).join(','))].join('\n');
  }
  private summary(row: any, timestamp = 0): TimeSeriesStatsPoint {
    const requestCounts = emptyRequestCounts(), httpStatusCounts = emptyHttpCounts(), transportCounts = emptyTransportCounts();
    for (const state of RESULT_STATES) requestCounts[state]=row[state] ?? 0;
    for (const key of Object.keys(httpStatusCounts) as (keyof HttpStatusCounts)[]) httpStatusCounts[key]=row[key] ?? 0;
    for (const key of Object.keys(transportCounts) as (keyof TransportCounts)[]) transportCounts[key]=row['transport_'+key] ?? 0;
    const ended=Object.entries(requestCounts).reduce((n,[state,count])=>n+(state==='running'?0:count),0);
    return { timestamp,totalRequests: row.total ?? 0,successRequests: requestCounts.succeeded,failedRequests: requestCounts.failed,
      successRate:ended?requestCounts.succeeded/ended*100:null,failureRate:ended?requestCounts.failed/ended*100:null,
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
    if (!size || endTime-startTime!==3600000 || startTime%size || endTime%size) throw new Error('Invalid stats history range');
    const result=[]; for(let timestamp=startTime+size;timestamp<=endTime;timestamp+=size) {
      const stats=await this.getStats(startTime,timestamp); result.push({timestamp,requests:stats.totalRequests,errors:stats.failedRequests,responseTime:stats.avgResponseTime});
    } return result;
  }
  private upstreams(startTime: number,endTime: number,scope:RequestLogScope='request'): UpstreamOutcomeStats[] {
    // This endpoint counts upstream executions, not logical request results.
    const succeeded=scope==='connection'
      ? "transport_type='websocket' AND transport_outcome='completed' AND status=101"
      : "(transport_type='http' AND transport_outcome='completed' AND status>=200 AND status<400 AND (protocol_outcome IS NULL OR protocol_outcome='completed')) OR (transport_type='websocket' AND protocol_outcome='completed' AND COALESCE(transport_outcome,'unknown') NOT IN ('failed','cancelled'))";
    const failed=scope==='connection'
      ? "transport_outcome='failed' OR status>=400"
      : "transport_outcome='failed' OR (transport_type='http' AND status>=400) OR protocol_outcome='failed'";
    const rows=this.db.query(`SELECT COALESCE(attempt_upstream,upstream) AS target,COUNT(*) AS total,
       SUM(${succeeded}) AS succeeded,
       SUM(${failed}) AS failed,
      ${[2,3,4,5].map(n=>`SUM(transport_type='http' AND status>=${n*100} AND status<${(n+1)*100}) AS status${n}xx`).join(',')},
       SUM(transport_type='http' AND status>=100 AND status<200) AS statusOther,
      ${['pending','completed','failed','cancelled','unknown'].map(state=>`SUM(COALESCE(transport_outcome,'unknown')='${state}') AS transport_${state}`).join(',')},
      SUM(transport_type='http' AND status BETWEEN 200 AND 299 AND transport_outcome='failed') AS failed2xx
       FROM access_logs WHERE main_request=0 AND record_kind='attempt' AND scope=? AND timestamp>=? AND timestamp<?
       AND COALESCE(attempt_upstream,upstream) IS NOT NULL GROUP BY target ORDER BY total DESC,target`).all(scope,startTime,endTime) as any[];
    const total=rows.reduce((n,row)=>n+row.total,0);
    return rows.map(row=>{const {timestamp,avgResponseTime,requestCounts,...stats}=this.summary(row);
      return {...stats,scope,unit:'attempt',upstream:row.target,count:stats.totalRequests,
      percentage:total ? stats.totalRequests/total*100 : 0,successRate:stats.totalRequests ? stats.successRequests/stats.totalRequests*100 : 0,
      failureRate:stats.totalRequests ? stats.failedRequests/stats.totalRequests*100 : 0,...stats.httpStatusCounts,failed2xx:row.failed2xx ?? 0};});
  }
  async getDashboardStats(startTime:number,endTime:number,interval:'minute'|'30min'|'hour'|'day'):Promise<DashboardStats> {
    return this.db.transaction(()=>{
      const connections=this.queryStats(startTime,endTime,'connection');
      return {timeSeries:this.queryTimeSeriesStats(startTime,endTime,interval),upstreams:this.upstreams(startTime,endTime),
        ...this.queryStats(startTime,endTime),connectionCounts:connections.requestCounts,totalConnections:connections.totalRequests,
        connectionUpstreams:this.upstreams(startTime,endTime,'connection')};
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
