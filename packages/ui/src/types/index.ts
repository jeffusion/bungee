import type { DirectionalModificationRules } from '@jeffusion/bungee-types';
// Monitoring types for dashboard
export type TimeRange = '1h' | '12h' | '24h';
export type RequestLogScope = 'request' | 'connection';

/**
 * 插件配置值类型
 * 定义了插件配置中允许的值类型
 */
export type PluginConfigValue =
  | string
  | number
  | boolean
  | null
  | PluginConfigValue[]
  | { [key: string]: PluginConfigValue };

export interface PluginConfig {
  name: string;
  options?: Record<string, PluginConfigValue>;
}

export interface HttpStatusCounts {
  status2xx: number; status3xx: number; status4xx: number; status5xx: number; statusOther: number;
}
export interface RequestCounts {
  running: number;
  succeeded: number;
  failed: number;
  cancelled: number;
  incomplete: number;
  unconfirmed: number;
}
export interface TransportCounts {
  pending: number; completed: number; failed: number; cancelled: number; unknown: number;
}
export type CountHistory<T> = { [K in keyof T]: number[] };

export interface StatsHistoryV2 {
  requestCounts?: CountHistory<RequestCounts>;
  httpStatusCounts?: CountHistory<HttpStatusCounts>;
  transportCounts?: CountHistory<TransportCounts>;
  timestamps: string[];
  requests: number[];
  errors: number[];
  responseTime: number[];
  successRate: (number | null)[];
  failureRate: (number | null)[];
}

export interface UpstreamDistribution {
  upstream: string;
  count: number;
  percentage: number;
}

export interface UpstreamFailureStats {
  upstream: string;
  totalRequests: number;
  failedRequests: number;
  successRequests: number;
  failureRate: number | null;
  cancelledRequests?: number;
}

export interface UnifiedUpstreamStats {
  upstream: string;
  count: number;
  percentage: number;
  totalRequests: number;
  successRequests: number;
  failedRequests: number;
  failureRate: number | null;
  cancelledRequests?: number;
}

export interface UpstreamStatusCodeStats {
  upstream: string;
  status2xx: number;
  status3xx: number;
  status4xx: number;
  status5xx: number;
  totalRequests: number;
}

export interface UpstreamOutcomeStats extends UpstreamStatusCodeStats {
  pendingAttempts: number;
  scope: RequestLogScope;
  unit: 'attempt';
  upstream: string;
  count: number;
  percentage: number;
  totalRequests: number;
  successRequests: number;
  failedRequests: number;
  successRate: number | null;
  failureRate: number | null;
  cancelledRequests: number;
  status2xx: number;
  status3xx: number;
  status4xx: number;
  status5xx: number;
  statusOther: number;
  failed2xx: number;
  httpStatusCounts?: HttpStatusCounts;
  transportCounts?: TransportCounts;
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

export interface DashboardStats {
  avgResponseTime: number;
  requestCounts: RequestCounts;
  httpStatusCounts: HttpStatusCounts;
  transportCounts: TransportCounts;
  connectionCounts: RequestCounts;
  totalConnections: number;
  totalRequests: number;
  successRate: number | null;
  failureRate: number | null;
  connectionUpstreams: UpstreamOutcomeStats[];
  routeUpstreams: RouteUpstreamAttemptsSnapshot;
  topologyEdges?: TopologyEdgeStatsSnapshot;
  startTime: number;
  endTime: number;
  range: TimeRange;
  units: { history: 'request'; upstreams: 'upstream_attempt' };
  history: StatsHistoryV2;
  upstreams: UpstreamOutcomeStats[];
}

export interface SystemInfo {
  version: string;
  uptime: number;
  workers: WorkerInfo[];
}

export interface WorkerInfo {
  workerId: number;
  pid: number;
  status: 'ready' | 'starting' | 'shutting_down' | 'stopped';
  startTime: string;
}

export interface ValidationResult {
  valid: boolean;
  error?: string;
}

export interface AuthConfig {
  enabled: boolean;
  tokens: string[];
}

export interface AppConfig {
  config_version?: number;
  log_level?: string;
  body_parser_limit?: string;
  auth?: AuthConfig;
  services?: Service[];
  routes?: Route[];
  [key: string]: any;
}

export interface Route extends DirectionalModificationRules {
  path: string;
  path_rewrite?: { [pattern: string]: string };
  service?: string;
  endpoints?: Upstream[];
  transformer?: string | object;
  auth?: AuthConfig;
  timeouts?: RouteTimeoutsConfig;
  failover?: FailoverConfig;
}

export interface Service {
  name: string;
  endpoints: Upstream[];
  health_check?: ServiceHealthCheckConfig;
  failover?: FailoverConfig;
  plugins?: Array<PluginConfig | string>;
  load_balancing?: LoadBalancingConfig;
}

export interface Upstream extends DirectionalModificationRules {
  _uid?: string;
  id?: string;
  target: string;
  weight?: number;
  priority?: number;
  transformer?: string | object;
  is_disabled?: boolean;
  description?: string;
  condition?: string;
}

export interface ModificationRules {
  add?: Record<string, any>;
  remove?: string[];
  replace?: Record<string, any>;
  default?: Record<string, any>;
}

export interface RouteTimeoutsConfig {
  request_ms?: number;
  first_response_ms?: number;
}

export interface HashPolicyConfig {
  header?: string;
  expression?: string;
}

export interface LoadBalancingConfig {
  policy: 'weighted_random' | 'round_robin' | 'least_requests' | 'consistent_hash';
  hash_policy?: HashPolicyConfig;
}

export interface FailoverPassiveHealthConfig {
  consecutive_failures?: number;
  healthy_successes?: number;
  auto_disable_threshold?: number;
}

export interface FailoverRecoveryConfig {
  backoff_base_ms?: number;
  probe_timeout_ms?: number;
}

export interface ServiceHealthCheckConfig {
  enabled: boolean;
  interval_ms?: number;
  timeout_ms?: number;
  path?: string;
  method?: string;
  expected_status?: number[];
  unhealthy_threshold?: number;
  healthy_threshold?: number;
  body?: string;
  content_type?: string;
  headers?: Record<string, string>;
  query?: Record<string, string>;
  auto_enable_on_active_health_check?: boolean;
}

export interface FailoverConfig {
  enabled: boolean;
  retry_on?: number | string | (number | string)[];
  retry_on_response?: string[];
  passive_health?: FailoverPassiveHealthConfig;
  recovery?: FailoverRecoveryConfig;
  slow_start?: {
    enabled: boolean;
    duration_ms?: number;
    initial_weight_factor?: number;
  };
}
