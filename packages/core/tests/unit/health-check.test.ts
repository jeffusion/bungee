import { describe, test, expect, beforeEach, spyOn } from 'bun:test';
import type { AppConfig } from '@jeffusion/bungee-types';
import { createRuntimeStateStore } from '../../src/worker/state/runtime-state';
import type { EffectiveRouteConfig, RuntimeUpstream } from '../../src/worker/types';
import {
  getHealthCheckConfig,
  processHealthCheckResult,
  type HealthCheckResult,
  type HealthCheckConfig,
} from '../../src/worker/health/checker';

const defaultConfig: HealthCheckConfig = {
  enabled: true,
  interval_ms: 10000,
  timeout_ms: 3000,
  path: '/health',
  method: 'GET',
  expected_status: [200],
  unhealthy_threshold: 3,
  healthy_threshold: 2,
  auto_enable_on_health_check: true,
  content_type: 'application/json',
};

function buildConfig(overrides: Partial<HealthCheckConfig> = {}): HealthCheckConfig {
  return {
    ...defaultConfig,
    ...overrides,
    expected_status: overrides.expected_status ?? [...defaultConfig.expected_status],
    auto_enable_on_health_check: overrides.auto_enable_on_health_check ?? defaultConfig.auto_enable_on_health_check,
  };
}

describe('Health Check - Configuration', () => {
  test('should return null when health check is not enabled', () => {
    const route: EffectiveRouteConfig = {
      path: '/api',
      endpoints: [{ target: 'http://server1.com' }],
      failover: {
        enabled: true,
        retry_on: [502, 503],
      },
    };

    const config = getHealthCheckConfig(route);
    expect(config).toBeNull();
  });

  test('should return config with defaults when health check is enabled', () => {
    const route: EffectiveRouteConfig = {
      path: '/api',
      endpoints: [{ target: 'http://server1.com' }],
      failover: {
        enabled: true,
        retry_on: [502, 503],
      },
      service_health_check: {
        enabled: true,
      },
    };

    const config = getHealthCheckConfig(route);
    expect(config).not.toBeNull();
    expect(config?.enabled).toBe(true);
    expect(config?.interval_ms).toBe(10000);
    expect(config?.timeout_ms).toBe(3000);
    expect(config?.path).toBe('/health');
    expect(config?.method).toBe('GET');
    expect(config?.expected_status).toEqual([200]);
    expect(config?.unhealthy_threshold).toBe(3);
    expect(config?.healthy_threshold).toBe(2);
    expect(config?.auto_enable_on_health_check).toBe(true);
  });

  test('should use custom configuration values', () => {
    const route: EffectiveRouteConfig = {
      path: '/api',
      endpoints: [{ target: 'http://server1.com' }],
      failover: {
        enabled: true,
        retry_on: [502, 503],
        passive_health: {},
      },
      service_health_check: {
        enabled: true,
        interval_ms: 5000,
        timeout_ms: 2000,
        path: '/custom-health',
        method: 'POST',
        expected_status: [200, 204],
        unhealthy_threshold: 5,
        healthy_threshold: 3,
        auto_enable_on_active_health_check: false,
      },
    };

    const config = getHealthCheckConfig(route);
    expect(config).not.toBeNull();
    expect(config?.interval_ms).toBe(5000);
    expect(config?.timeout_ms).toBe(2000);
    expect(config?.path).toBe('/custom-health');
    expect(config?.method).toBe('POST');
    expect(config?.expected_status).toEqual([200, 204]);
    expect(config?.unhealthy_threshold).toBe(5);
    expect(config?.healthy_threshold).toBe(3);
    expect(config?.auto_enable_on_health_check).toBe(false);
  });
});

describe('Health Check - Result Processing', () => {
  let upstream: RuntimeUpstream;

  beforeEach(() => {
    upstream = {
      upstream_id: 'server1',
      target: 'http://server1.com',
      weight: 100,
      status: 'HEALTHY',
      last_failure_time: undefined,
      consecutive_failures: 0,
      consecutive_successes: 0,
      health_check_successes: 0,
      health_check_failures: 0,
      recovery_attempt_count: 0,
    };
  });

  test('should increment success counter on successful health check', () => {
    const result: HealthCheckResult = {
      upstream: 'http://server1.com',
      success: true,
      status: 200,
      latency: 50,
      timestamp: Date.now(),
    };

    processHealthCheckResult(upstream, result, buildConfig());

    expect(upstream.health_check_successes).toBe(1);
    expect(upstream.health_check_failures).toBe(0);
    expect(upstream.status as RuntimeUpstream['status']).toBe('HEALTHY');
  });

  test('should mark as UNHEALTHY after reaching unhealthy threshold', () => {
    const result: HealthCheckResult = {
      upstream: 'http://server1.com',
      success: false,
      status: 503,
      latency: 50,
      timestamp: Date.now(),
    };

    const config = buildConfig();
    processHealthCheckResult(upstream, result, config);
    processHealthCheckResult(upstream, result, config);
    processHealthCheckResult(upstream, result, config);

    expect(upstream.status).toBe('UNHEALTHY');
    expect(upstream.last_failure_time).toBeDefined();
  });

  test('should mark as HEALTHY after reaching healthy threshold', () => {
    upstream.status = 'UNHEALTHY';
    upstream.last_failure_time = Date.now() - 10000;

    const result: HealthCheckResult = {
      upstream: 'http://server1.com',
      success: true,
      status: 200,
      latency: 50,
      timestamp: Date.now(),
    };

    const config = buildConfig();
    processHealthCheckResult(upstream, result, config);
    processHealthCheckResult(upstream, result, config);

    expect(upstream.status as RuntimeUpstream['status']).toBe('HEALTHY');
    expect(upstream.last_failure_time).toBeUndefined();
  });

  test('should respect auto_enable_on_health_check=false', () => {
    upstream.status = 'UNHEALTHY';
    upstream.is_disabled = true;
    upstream.health_check_successes = 1;

    const result: HealthCheckResult = {
      upstream: 'http://server1.com',
      success: true,
      status: 200,
      latency: 50,
      timestamp: Date.now(),
    };

    processHealthCheckResult(upstream, result, buildConfig({ auto_enable_on_health_check: false }));

    expect(upstream.status as RuntimeUpstream['status']).toBe('HEALTHY');
    expect(upstream.is_disabled).toBe(true);
  });
});

test('each configuration owns its probe timers, selector cursors, counters, and half-open slots', async () => {
  const config: AppConfig = { routes: [], services: [{ id: 'shared', name: 'shared',
    endpoints: [{ id: 'a', target: 'http://a.test' }, { id: 'b', target: 'http://b.test' }],
    health_check: { enabled: true, interval_ms: 10_000, timeout_ms: 3_000 } }] };
  const serving = createRuntimeStateStore(config, { startHealthChecks: false });
  const prepared = createRuntimeStateStore(config, { startHealthChecks: false });
  const pendingProbe = Promise.withResolvers<Response>();
  const once = new Map<number, () => void>();
  const recurring = new Map<number, () => void>();
  let nextTimer = 0;
  const timeout = spyOn(globalThis, 'setTimeout').mockImplementation((fn, _delay, ...args) => {
    const id = ++nextTimer;
    once.set(id, () => { once.delete(id); fn(...args); });
    return id as unknown as ReturnType<typeof setTimeout>;
  });
  const interval = spyOn(globalThis, 'setInterval').mockImplementation((fn, _delay, ...args) => {
    const id = ++nextTimer;
    recurring.set(id, () => fn(...args));
    return id as unknown as ReturnType<typeof setInterval>;
  });
  const clearOnce = spyOn(globalThis, 'clearTimeout').mockImplementation(id => { once.delete(Number(id)); });
  const clearRecurring = spyOn(globalThis, 'clearInterval').mockImplementation(id => { recurring.delete(Number(id)); });
  const fetchProbe = spyOn(globalThis, 'fetch').mockImplementation(() => pendingProbe.promise);
  try {
    const a = serving.get('shared')!.upstreams[0]!;
    const b = prepared.get('shared')!.upstreams[0]!;
    expect(a).not.toBe(b);
    expect(serving.nextRoundRobinIndex('shared', 2)).toBe(0);
    expect(serving.nextRoundRobinIndex('shared', 2)).toBe(1);
    expect(prepared.nextRoundRobinIndex('shared', 2)).toBe(0);
    serving.incrementActiveRequests('shared', 'a');
    expect(prepared.getActiveRequestCount('shared', 'a')).toBe(0);
    expect(serving.tryAcquireHalfOpenSlot('shared', 'a')).toBe(true);
    expect(prepared.tryAcquireHalfOpenSlot('shared', 'a')).toBe(true);
    expect(serving.tryAcquireHalfOpenSlot('shared', 'a')).toBe(false);

    expect(serving.getActiveSchedulerCount()).toBe(0);
    expect(once.size + recurring.size).toBe(0);
    serving.startHealthChecks();
    serving.startHealthChecks();
    expect(serving.getActiveSchedulerCount()).toBe(1);
    expect(prepared.getActiveSchedulerCount()).toBe(0);
    expect(once.size).toBe(1);
    expect(recurring.size).toBe(1);
    recurring.values().next().value!();
    expect(once.size).toBe(2);
    serving.stopHealthChecks();
    expect(once.size + recurring.size).toBe(0);
    expect(fetchProbe).not.toHaveBeenCalled();

    serving.startHealthChecks();
    once.values().next().value!();
    expect(fetchProbe).toHaveBeenCalledTimes(2);
    serving.stopHealthChecks();
    prepared.startHealthChecks();
    expect(serving.getActiveSchedulerCount()).toBe(0);
    expect(prepared.getActiveSchedulerCount()).toBe(1);
    pendingProbe.resolve(new Response(null, { status: 503 }));
    // This timer registry now contains only the other instance's initial probe:
    // the resolved fetches clear their own timeout in performHealthCheck.
    await pendingProbe.promise;
    await Promise.resolve();
    expect(once.size).toBe(1);
    expect(a.health_check_failures).toBe(0);
    expect(b.health_check_failures).toBe(0);
    expect(serving.get('shared')!.upstreams[0]).toBe(a);
    expect(serving.getActiveRequestCount('shared', 'a')).toBe(1);
    expect(serving.tryAcquireHalfOpenSlot('shared', 'a')).toBe(false);
  } finally {
    pendingProbe.resolve(new Response(null, { status: 503 }));
    serving.cleanup(); prepared.cleanup();
    fetchProbe.mockRestore(); clearRecurring.mockRestore(); clearOnce.mockRestore(); interval.mockRestore(); timeout.mockRestore();
  }
});

test('endpoint providers own their upstream reachability, so probes only visit plain endpoints', async () => {
  const config: AppConfig = { routes: [], services: [{ id: 'mixed', name: 'mixed',
    endpoints: [{ id: 'plain', target: 'http://plain.test' },
      { id: 'managed', target: 'https://chatgpt.com',
        provider: { plugin: 'chatgpt-oauth', provider: 'chatgpt-account', profile: 'codex', ref: 'acct-1' } }],
    health_check: { enabled: true, interval_ms: 10_000, timeout_ms: 3_000 } }] };
  const serving = createRuntimeStateStore(config, { startHealthChecks: false });
  const pendingProbe = Promise.withResolvers<Response>();
  const once = new Map<number, () => void>();
  const recurring = new Map<number, () => void>();
  let nextTimer = 0;
  const timeout = spyOn(globalThis, 'setTimeout').mockImplementation((fn, _delay, ...args) => {
    const id = ++nextTimer;
    once.set(id, () => { once.delete(id); fn(...args); });
    return id as unknown as ReturnType<typeof setTimeout>;
  });
  const interval = spyOn(globalThis, 'setInterval').mockImplementation((fn, _delay, ...args) => {
    const id = ++nextTimer;
    recurring.set(id, () => fn(...args));
    return id as unknown as ReturnType<typeof setInterval>;
  });
  const clearOnce = spyOn(globalThis, 'clearTimeout').mockImplementation(id => { once.delete(Number(id)); });
  const clearRecurring = spyOn(globalThis, 'clearInterval').mockImplementation(id => { recurring.delete(Number(id)); });
  const fetchProbe = spyOn(globalThis, 'fetch').mockImplementation(() => pendingProbe.promise);
  try {
    const plain = serving.get('mixed')!.upstreams[0]!;
    const managed = serving.get('mixed')!.upstreams[1]!;
    expect(managed.upstream_id).toBe('managed');
    serving.startHealthChecks();
    once.values().next().value!();
    expect(fetchProbe).toHaveBeenCalledTimes(1);
    expect(String(fetchProbe.mock.calls[0]![0])).toBe('http://plain.test/health');
    pendingProbe.resolve(new Response(null, { status: 200 }));
    await pendingProbe.promise;
    await Promise.resolve();
    expect(plain.health_check_successes).toBe(1);
    expect(managed.health_check_successes).toBe(0);
    expect(managed.health_check_failures).toBe(0);
    expect(managed.status).toBe('HEALTHY');
  } finally {
    pendingProbe.resolve(new Response(null, { status: 200 }));
    serving.cleanup();
    fetchProbe.mockRestore(); clearRecurring.mockRestore(); clearOnce.mockRestore(); interval.mockRestore(); timeout.mockRestore();
  }
});
