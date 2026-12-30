import type { DashboardStats, StatsHistoryV2, UpstreamOutcomeStats } from '../../types';

export function successHistory(history: StatsHistoryV2 | null): number[] {
  if (!history?.successRate) return [];
  return history.successRate.map(rate => rate ?? Number.NaN);
}

export function failureHistory(history: StatsHistoryV2 | null): number[] {
  return history?.errors ?? [];
}

export function dashboardMetrics(snapshot: DashboardStats) {
  const totalRequests = snapshot.totalRequests;
  const rangeMinutes = snapshot.range === '1h' ? 60 : snapshot.range === '12h' ? 720 : 1440;
  return {
    totalRequests,
    requestsPerMinute: totalRequests / rangeMinutes,
    successRate: snapshot.successRate,
    failureRate: snapshot.failureRate,
    failedRequests: snapshot.requestCounts.failed,
    cancelledRequests: snapshot.requestCounts.cancelled,
    avgResponseTime: snapshot.avgResponseTime,
  };
}

type AttemptCounts = Pick<UpstreamOutcomeStats, 'upstream' | 'totalRequests' | 'successRequests' | 'failedRequests' |
  'cancelledRequests' | 'pendingAttempts' | 'status2xx' | 'status3xx' | 'status4xx' | 'status5xx' | 'statusOther'>;

const defaultPorts: Record<string, string> = { 'https:': '443', 'wss:': '443', 'http:': '80', 'ws:': '80' };

function hostPort(target: string) {
  let url: URL;
  try { url = new URL(target); } catch { return target; }
  if (!url.hostname) return target;
  const port = url.port || defaultPorts[url.protocol];
  return port ? `${url.hostname}:${port}` : url.host;
}

export function groupUpstreams(rows: readonly AttemptCounts[]) {
  const groups = new Map<string, AttemptCounts>();
  let total = 0;
  for (const row of rows) {
    const upstream = hostPort(row.upstream);
    const group = groups.get(upstream) ?? { upstream, totalRequests: 0, successRequests: 0, failedRequests: 0,
      cancelledRequests: 0, pendingAttempts: 0, status2xx: 0, status3xx: 0, status4xx: 0, status5xx: 0, statusOther: 0 };
    for (const key of ['totalRequests', 'successRequests', 'failedRequests', 'cancelledRequests', 'pendingAttempts',
      'status2xx', 'status3xx', 'status4xx', 'status5xx', 'statusOther'] as const) group[key] += row[key];
    groups.set(upstream, group);
    total += row.totalRequests;
  }
  return Array.from(groups.values(), row => {
    // A pending transport can already have a classified HTTP or protocol failure.
    const eligible = row.totalRequests - row.cancelledRequests - row.pendingAttempts;
    return { ...row, percentage: total ? row.totalRequests / total * 100 : 0,
      successRate: eligible ? row.successRequests / eligible * 100 : null,
      failureRate: eligible ? row.failedRequests / eligible * 100 : null };
  }).sort((a, b) => b.totalRequests - a.totalRequests || a.upstream.localeCompare(b.upstream));
}

export type DashboardUpstream = ReturnType<typeof groupUpstreams>[number];

export function rankFailures(rows: DashboardUpstream[]) {
  return rows.filter(row => (row.failedRequests ?? 0) > 0)
    .toSorted((a, b) => (b.failedRequests ?? 0) - (a.failedRequests ?? 0));
}
