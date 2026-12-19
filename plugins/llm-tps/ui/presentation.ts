import type { TpsEndpointStats, TpsModelStats, TpsRouteStats } from '../contract';

export function formatTps(value: number | null | undefined): string {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 }).format(value) : '—';
}

export function rankedEndpoints(rows: readonly TpsEndpointStats[]): TpsEndpointStats[] {
  return [...rows].sort((a, b) => (b.tps ?? -1) - (a.tps ?? -1)
    || a.upstreamHost.localeCompare(b.upstreamHost));
}

export function rankedModels(rows: readonly TpsModelStats[]): TpsModelStats[] {
  return [...rows].sort((a, b) => (b.tps ?? -1) - (a.tps ?? -1)
    || a.model.localeCompare(b.model));
}

export function rankedRoutes(rows: readonly TpsRouteStats[]): TpsRouteStats[] {
  return [...rows].sort((a, b) => (b.tps ?? -1) - (a.tps ?? -1)
    || a.routeId.localeCompare(b.routeId));
}
