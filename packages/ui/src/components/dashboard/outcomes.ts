import type { DashboardStats, StatsHistoryV2, RequestCounts, UpstreamOutcomeStats } from '../../types';

export function terminalTotal(counts: RequestCounts | undefined): number {
  if (!counts) return 0;
  return (
    (counts.succeeded ?? 0) +
    (counts.failed ?? 0) +
    (counts.cancelled ?? 0) +
    (counts.incomplete ?? 0) +
    (counts.unconfirmed ?? 0)
  );
}

export function successRate(counts: RequestCounts): number | null {
  const denominator = terminalTotal(counts);
  if (denominator === 0) return null;
  return ((counts.succeeded ?? 0) / denominator) * 100;
}

export function failureRate(counts: RequestCounts): number | null {
  const denominator = terminalTotal(counts);
  if (denominator === 0) return null;
  return ((counts.failed ?? 0) / denominator) * 100;
}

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
    avgResponseTime: snapshot.avgResponseTime,
  };
}

export function rankFailures(rows: UpstreamOutcomeStats[]): UpstreamOutcomeStats[] {
  return rows.filter(row => (row.failedRequests ?? 0) > 0)
    .toSorted((a, b) => (b.failedRequests ?? 0) - (a.failedRequests ?? 0));
}
