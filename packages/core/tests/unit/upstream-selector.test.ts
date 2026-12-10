import { afterEach, beforeEach, describe, it, expect, spyOn } from 'bun:test';
import { selectUpstream } from '../../src/worker/upstream/selector';
import { createRuntimeStateStore } from '../../src/worker/state/runtime-state';
const runtimeState = createRuntimeStateStore();
import type { EffectiveRouteConfig, RuntimeUpstream } from '../../src/worker/types';
import type { ExpressionContext } from '../../src/expression-engine';

// Helper function to create mock upstream with required fields
function createUpstream(overrides: Partial<RuntimeUpstream> = {}): RuntimeUpstream {
  const upstream_id = overrides.upstream_id
    ?? (typeof overrides.target === 'string' ? overrides.target : 'upstream-default');

  return {
    target: 'http://example.com',
    status: 'HEALTHY',
    weight: 100,
    priority: 1,
    consecutive_failures: 0,
    consecutive_successes: 0,
    recovery_attempt_count: 0,
    ...overrides,
    upstream_id
  };
}

describe('selectUpstream', () => {
  beforeEach(() => runtimeState.cleanup());
  afterEach(() => runtimeState.cleanup());

  const baseContext: ExpressionContext = {
    headers: {},
    body: { model: 'gpt-4' },
    url: { pathname: '/api', search: '', host: 'localhost', protocol: 'http:' },
    method: 'POST',
    env: {},
  };

  it('should return undefined for empty array', () => {
    const result = selectUpstream([], undefined, undefined, runtimeState);
    expect(result).toBeUndefined();
  });

  it('should select the only upstream', () => {
    const upstreams: RuntimeUpstream[] = [
      createUpstream({
        target: 'http://localhost:3000',
      })
    ];
    const result = selectUpstream(upstreams, undefined, undefined, runtimeState);
    expect(result).toBe(upstreams[0]);
  });

  it('should select from single priority group', () => {
    const upstreams: RuntimeUpstream[] = [
      createUpstream({
        target: 'http://server1:3000',
      }),
      createUpstream({
        target: 'http://server2:3000',
      })
    ];
    const result = selectUpstream(upstreams, undefined, undefined, runtimeState);
    expect(result).toBeDefined();
    expect([upstreams[0], upstreams[1]]).toContain(result!);
  });

  it('should prioritize lower priority numbers', () => {
    const upstreams: RuntimeUpstream[] = [
      createUpstream({
        target: 'http://priority2:3000',
        priority: 2
      }),
      createUpstream({
        target: 'http://priority1:3000',
        priority: 1
      })
    ];

    // Run multiple times to ensure priority 1 always wins
    for (let i = 0; i < 10; i++) {
      const result = selectUpstream(upstreams, undefined, undefined, runtimeState);
      expect(result?.priority).toBe(1);
      expect(result?.target).toBe('http://priority1:3000');
    }
  });

  it('should use weighted random within same priority', () => {
    const upstreams: RuntimeUpstream[] = [
      createUpstream({
        target: 'http://heavy:3000',
        weight: 900,  // 90% weight
      }),
      createUpstream({
        target: 'http://light:3000',
        weight: 100,  // 10% weight
      })
    ];

    // Run 100 times and check distribution
    const counts = { heavy: 0, light: 0 };
    for (let i = 0; i < 100; i++) {
      const result = selectUpstream(upstreams, undefined, undefined, runtimeState);
      if (result?.target === 'http://heavy:3000') counts.heavy++;
      if (result?.target === 'http://light:3000') counts.light++;
    }

    // Heavy should be selected more often (allow for randomness)
    expect(counts.heavy).toBeGreaterThan(counts.light);
    // Heavy should get roughly 90% (with tolerance for randomness)
    expect(counts.heavy).toBeGreaterThan(70);
    expect(counts.heavy).toBeLessThan(100);
  });

  it('should handle upstreams with default weight (100)', () => {
    const withoutWeight = createUpstream({ target: 'http://server1:3000' });
    delete (withoutWeight as { weight?: number }).weight;

    const upstreams: RuntimeUpstream[] = [
      withoutWeight,
      createUpstream({
        target: 'http://server2:3000',
        weight: 100,
      })
    ];

    expect(withoutWeight).not.toHaveProperty('weight');

    // Omitted weight must behave as 100: 0.49 picks the first, 0.51 the second.
    const random = spyOn(Math, 'random');
    try {
      random.mockReturnValue(0.49);
      expect(selectUpstream(upstreams, undefined, undefined, runtimeState)).toBe(upstreams[0]);
      random.mockReturnValue(0.51);
      expect(selectUpstream(upstreams, undefined, undefined, runtimeState)).toBe(upstreams[1]);
    } finally {
      random.mockRestore();
    }
  });

  it('should handle upstreams with default priority (1)', () => {
    const withoutPriority = createUpstream({ target: 'http://server1:3000', weight: 100 });
    delete (withoutPriority as { priority?: number }).priority;

    const upstreams: RuntimeUpstream[] = [
      withoutPriority,
      createUpstream({
        target: 'http://server2:3000',
        weight: 100,
        priority: 1
      })
    ];

    expect(withoutPriority).not.toHaveProperty('priority');

    // Omitted priority must join the explicit priority-1 group: both peers are selectable.
    const random = spyOn(Math, 'random');
    try {
      random.mockReturnValue(0.49);
      expect(selectUpstream(upstreams, undefined, undefined, runtimeState)).toBe(upstreams[0]);
      random.mockReturnValue(0.51);
      expect(selectUpstream(upstreams, undefined, undefined, runtimeState)).toBe(upstreams[1]);
    } finally {
      random.mockRestore();
    }
  });

  it('should skip priority groups with zero total weight', () => {
    const upstreams: RuntimeUpstream[] = [
      createUpstream({
        target: 'http://zero-weight:3000',
        weight: 0,
        priority: 1
      }),
      createUpstream({
        target: 'http://normal:3000',
        weight: 100,
        priority: 2
      })
    ];

    const result = selectUpstream(upstreams, undefined, undefined, runtimeState);
    expect(result?.target).toBe('http://normal:3000');
  });

  it('should handle mixed priority levels correctly', () => {
    const upstreams: RuntimeUpstream[] = [
      createUpstream({
        target: 'http://p3:3000',
        priority: 3
      }),
      createUpstream({
        target: 'http://p1-a:3000',
        priority: 1
      }),
      createUpstream({
        target: 'http://p2:3000',
        priority: 2
      }),
      createUpstream({
        target: 'http://p1-b:3000',
        priority: 1
      })
    ];

    // Should always select from priority 1
    for (let i = 0; i < 20; i++) {
      const result = selectUpstream(upstreams, undefined, undefined, runtimeState);
      expect(result?.priority).toBe(1);
      expect(['http://p1-a:3000', 'http://p1-b:3000']).toContain(result!.target);
    }
  });

  it('should respect condition filtering when context provided', () => {
    const upstreams: RuntimeUpstream[] = [
      createUpstream({ target: 'http://match', condition: "{{ body.model === 'gpt-4' }}" }),
      createUpstream({ target: 'http://no-match', condition: "{{ body.model === 'claude-3' }}" })
    ];

    for (let i = 0; i < 5; i++) {
      const result = selectUpstream(upstreams, undefined, baseContext, runtimeState);
      expect(result?.target).toBe('http://match');
    }
  });

  it('should return undefined when all upstreams filtered by condition', () => {
    const upstreams: RuntimeUpstream[] = [
      createUpstream({ target: 'http://filtered', condition: "{{ body.model === 'claude-3' }}" })
    ];

    const result = selectUpstream(upstreams, undefined, baseContext, runtimeState);
    expect(result).toBeUndefined();
  });

  it('should skip condition filtering when context is undefined', () => {
    const upstreams: RuntimeUpstream[] = [
      createUpstream({ target: 'http://conditional', condition: "{{ body.model === 'claude-3' }}" })
    ];

    const result = selectUpstream(upstreams, undefined, undefined, runtimeState);
    expect(result?.target).toBe('http://conditional');
  });

describe('consistent_hash (formerly stickySession)', () => {
  const stickyRoute: EffectiveRouteConfig = {
    path: '/sticky',
    service_references:[{id:'ref-'+('sticky-service'),service_id:'sticky-service',position:0,weight:100,priority:1,is_disabled:false}],
    endpoints: [
      { target: 'http://u1:3000', weight: 100, priority: 1 },
      { target: 'http://u2:3000', weight: 100, priority: 1 }
    ],
    load_balancing: {
      policy: 'consistent_hash',
      hash_policy: { expression: "{{ headers['x-session-id'] }}" }
    },
    state_key: 'sticky-service'
  };

    beforeEach(() => {
      runtimeState.set('sticky-service', {
        upstreams: [],
        load_balancing: {
          policy: 'consistent_hash',
          hash_policy: { expression: "{{ headers['x-session-id'] }}" }
        },
      });
    });

    const createStickyContext = (sessionId: string): ExpressionContext => ({
      ...baseContext,
      headers: {
        ...baseContext.headers,
        'x-session-id': sessionId
      }
    });

    it('should consistently select same upstream for same session key', () => {
      const upstreams: RuntimeUpstream[] = [
        createUpstream({ target: 'http://u1:3000', weight: 100, upstream_id: 'u1' }),
        createUpstream({ target: 'http://u2:3000', weight: 100, upstream_id: 'u2' })
      ];

      const context = createStickyContext('conv-42');
      const first = selectUpstream(upstreams, stickyRoute, context, runtimeState);

      expect(first).toBeDefined();
      for (let i = 0; i < 25; i++) {
        const selected = selectUpstream(upstreams, stickyRoute, context, runtimeState);
        expect(selected?.target).toBe(first?.target);
      }
    });

    it('should still honor priority ordering when stickySession is enabled', () => {
      const upstreams: RuntimeUpstream[] = [
        createUpstream({ target: 'http://p2:3000', priority: 2, upstream_id: 'p2' }),
        createUpstream({ target: 'http://p1-a:3000', priority: 1, upstream_id: 'p1-a' }),
        createUpstream({ target: 'http://p1-b:3000', priority: 1, upstream_id: 'p1-b' })
      ];

      for (let i = 0; i < 10; i++) {
        const result = selectUpstream(upstreams, stickyRoute, createStickyContext(`conv-${i}`), runtimeState);
        expect(result?.priority).toBe(1);
      }
    });

    it('should fall back to non-sticky weighted selection when sticky key is missing', () => {
      const upstreams: RuntimeUpstream[] = [
        createUpstream({ target: 'http://heavy:3000', weight: 900, upstream_id: 'heavy' }),
        createUpstream({ target: 'http://light:3000', weight: 100, upstream_id: 'light' })
      ];

      const noSessionContext: ExpressionContext = {
        ...baseContext,
        headers: {}
      };

      const counts = { heavy: 0, light: 0 };
      for (let i = 0; i < 100; i++) {
        const result = selectUpstream(upstreams, stickyRoute, noSessionContext, runtimeState);
        if (result?.target === 'http://heavy:3000') counts.heavy++;
        if (result?.target === 'http://light:3000') counts.light++;
      }

      expect(counts.heavy).toBeGreaterThan(counts.light);
    });
  });

  describe('health-aware selection', () => {
    const route: EffectiveRouteConfig = {
      path: '/test',
      endpoints: [],
      state_key: 'health-test',
    };

    it('weighted_random should NOT select UNHEALTHY upstream', () => {
      const upstreams: RuntimeUpstream[] = [
        createUpstream({ target: 'http://healthy:3000', upstream_id: 'healthy', status: 'HEALTHY' }),
        createUpstream({ target: 'http://unhealthy:3000', upstream_id: 'unhealthy', status: 'UNHEALTHY' }),
      ];

      for (let i = 0; i < 50; i++) {
        const result = selectUpstream(upstreams, route, undefined, runtimeState);
        expect(result?.status).not.toBe('UNHEALTHY');
      }

      expect(selectUpstream([upstreams[1]], route, undefined, runtimeState)).toBeUndefined();
    });

    it('consistent_hash should NOT select UNHEALTHY upstream', () => {
      const hashRoute: EffectiveRouteConfig = {
        ...route,
        load_balancing: { policy: 'consistent_hash', hash_policy: { header: 'x-session-id' } },
      };
      const upstreams: RuntimeUpstream[] = [
        createUpstream({ target: 'http://healthy:3000', upstream_id: 'healthy', status: 'HEALTHY' }),
        createUpstream({ target: 'http://unhealthy:3000', upstream_id: 'unhealthy', status: 'UNHEALTHY' }),
      ];
      const context: ExpressionContext = {
        ...baseContext,
        headers: { 'x-session-id': 'session-1' },
      };

      for (let i = 0; i < 25; i++) {
        const result = selectUpstream(upstreams, hashRoute, context, runtimeState);
        expect(result?.status).not.toBe('UNHEALTHY');
      }
    });

    it('HALF_OPEN allows only 1 in-flight request (second request skips)', () => {
      const halfOpenUpstream = createUpstream({
        target: 'http://half-open:3000',
        upstream_id: 'half-open',
        status: 'HALF_OPEN',
      });
      const healthyUpstream = createUpstream({
        target: 'http://healthy:3000',
        upstream_id: 'healthy',
        status: 'HEALTHY',
      });
      const upstreams = [halfOpenUpstream, healthyUpstream];

      const acquired = runtimeState.tryAcquireHalfOpenSlot('health-test', 'half-open');
      expect(acquired).toBe(true);

      const selected = selectUpstream(upstreams, route, undefined, runtimeState);
      expect(selected?.upstream_id).not.toBe('half-open');

      runtimeState.releaseHalfOpenSlot('health-test', 'half-open');

      const afterRelease = selectUpstream(upstreams, route, undefined, runtimeState);
      expect(['half-open', 'healthy']).toContain(afterRelease?.upstream_id ?? '');
    });
  });
});
