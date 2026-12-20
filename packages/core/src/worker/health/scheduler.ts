/**
 * Health check scheduler
 * Manages periodic health checks for all routes with active health checking enabled
 */

import { logger } from '../../logger';
import type { EffectiveRouteConfig, RuntimeUpstream } from '../types';
import { addJitter } from '../utils/jitter';
import {
  getHealthCheckConfig,
  performHealthCheck,
  processHealthCheckResult,
  type HealthCheckConfig,
} from './checker';

/**
 * Health check scheduler state
 */
interface HealthCheckScheduler {
  routePath: string;
  config: HealthCheckConfig;
  upstreams: RuntimeUpstream[];
  intervalId?: ReturnType<typeof setInterval>;
  initialTimer?: ReturnType<typeof setTimeout>;
  readonly pendingTimers: Set<ReturnType<typeof setTimeout>>;
  running: boolean;
}

/** Owns the active probe schedule for one runtime state instance. */
export class HealthCheckSchedulerManager {
  private readonly schedulers = new Map<string, HealthCheckScheduler>();

  start(routePath: string, route: EffectiveRouteConfig, upstreams: RuntimeUpstream[]): void {
    const config = getHealthCheckConfig(route);
    if (!config) {
      logger.debug({ routePath }, 'Health check not enabled for route');
      return;
    }
    this.stop(routePath);
    logger.info({ routePath, interval_ms: config.interval_ms, upstream_count: upstreams.length }, 'Starting health check scheduler');
    const scheduler: HealthCheckScheduler = { routePath, config, upstreams, running: true, pendingTimers: new Set() };
    scheduler.initialTimer = setTimeout(() => {
      scheduler.initialTimer = undefined;
      if (scheduler.running) void performHealthChecksForRoute(scheduler);
    }, addJitter(100, 0.5));
    scheduler.intervalId = setInterval(() => {
      if (!scheduler.running) return;
      const timer = setTimeout(() => {
        scheduler.pendingTimers.delete(timer);
        if (scheduler.running) void performHealthChecksForRoute(scheduler);
      }, addJitter(0, 0.1));
      scheduler.pendingTimers.add(timer);
    }, config.interval_ms);
    this.schedulers.set(routePath, scheduler);
  }

  stop(routePath: string): void {
    const scheduler = this.schedulers.get(routePath);
    if (!scheduler) return;
    logger.info({ routePath }, 'Stopping health check scheduler');
    scheduler.running = false;
    if (scheduler.initialTimer !== undefined) clearTimeout(scheduler.initialTimer);
    scheduler.initialTimer = undefined;
    if (scheduler.intervalId !== undefined) clearInterval(scheduler.intervalId);
    scheduler.intervalId = undefined;
    for (const timer of scheduler.pendingTimers) clearTimeout(timer);
    scheduler.pendingTimers.clear();
    this.schedulers.delete(routePath);
  }

  stopAll(): void {
    for (const routePath of this.schedulers.keys()) this.stop(routePath);
  }

  getActiveCount(): number {
    return this.schedulers.size;
  }
}

export function createHealthCheckSchedulerManager(): HealthCheckSchedulerManager {
  return new HealthCheckSchedulerManager();
}

/**
 * Perform health checks for all upstreams in a route
 *
 * @param scheduler - Health check scheduler
 */
async function performHealthChecksForRoute(scheduler: HealthCheckScheduler): Promise<void> {
  if (!scheduler.running) {
    return;
  }

  logger.debug(
    {
      routePath: scheduler.routePath,
      upstream_count: scheduler.upstreams.length,
    },
    'Performing health checks for route'
  );

  // Perform health checks for all upstreams in parallel; endpoint providers own their own upstream reachability.
  const checks = scheduler.upstreams.filter((upstream) => (upstream as unknown as { provider?: unknown }).provider === undefined).map(async (upstream) => {
    try {
      const result = await performHealthCheck(upstream, scheduler.config);
      if (!scheduler.running) return;
      processHealthCheckResult(upstream, result, scheduler.config);
    } catch (error) {
      logger.error(
        {
          routePath: scheduler.routePath,
          upstream: upstream.target,
          error: (error as Error).message,
        },
        'Health check failed with unexpected error'
      );
    }
  });

  await Promise.all(checks);

  logger.debug(
    {
      routePath: scheduler.routePath,
      healthy_count: scheduler.upstreams.filter((u) => u.status === 'HEALTHY').length,
      unhealthy_count: scheduler.upstreams.filter((u) => u.status === 'UNHEALTHY').length,
      half_open_count: scheduler.upstreams.filter((u) => u.status === 'HALF_OPEN').length,
    },
    'Health checks completed for route'
  );
}
