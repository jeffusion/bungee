import { businessRpc } from './rpc';
import type { ControlHostContext, DurableJson, PluginControl } from '@jeffusion/bungee-core/plugin';
import {
  TOKEN_BUDGET_SNAPSHOT_CONTRACT,
  type BudgetRule,
  type BudgetStateSnapshot,
} from '../contract';
import {
  bucketStatus,
  ruleMayMatchKey,
  validateRule,
  validateRuleId,
} from './policy';
import {
  deleteRule,
  getRule,
  listRules,
  publication,
  readKeySummary,
  readRuleUsage,
  recoverPending,
  recoverUsage,
  stateRpc,
  upsertRule,
} from './ledger';

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
}

function collectRefs(rule: BudgetRule) {
  return {
    ...(rule.match.routes?.length ? { routeIds: rule.match.routes } : {}),
    ...(rule.match.services?.length ? { serviceIds: rule.match.services } : {}),
    ...(rule.match.endpoints?.length ? { endpointIds: rule.match.endpoints } : {}),
    ...(rule.subject.scope === 'keys' && rule.subject.keyIds.length ? { keyIds: rule.subject.keyIds } : {}),
  };
}

function decodeSegment(pathname: string, indexFromEnd: number): string {
  const parts = pathname.split('/').filter(Boolean);
  return decodeURIComponent(parts[parts.length - 1 - indexFromEnd] ?? '');
}

function summarizeRule(rule: BudgetRule, snapshot: BudgetStateSnapshot, now = Date.now()) {
  const buckets = snapshot.buckets.filter(bucket => bucket.ruleId === rule.id);
  const statuses = buckets.map(bucket => bucketStatus(rule, bucket, now));
  const hasUnknown = statuses.some(status => status.status === 'unknown');
  const hasExhausted = statuses.some(status => status.status === 'exhausted');
  const primary = rule.subject.scope === 'all' || (rule.subject.scope === 'keys' && rule.subject.isolation === 'shared')
    ? bucketStatus(rule, buckets.find(bucket => bucket.bucketKey === 'global'), now)
    : null;
  return {
    ...rule,
    conditionExpression: `{{ pluginCondition('token-budget', '${rule.id}') }}`,
    bucketCount: buckets.length,
    status: !rule.enabled ? 'disabled' : hasUnknown ? 'unknown' : hasExhausted ? 'exhausted' : 'active',
    primaryUsage: primary,
  };
}

export function createControl(host: ControlHostContext): PluginControl {
  if (!host.durableState) throw new Error('token-budget.durable_state_required');
  const state = host.durableState;
  let ready = false;
  let cached: { version: number; value: DurableJson } = { version: 0, value: { version: 0, rules: [], buckets: [] } };
  let snapshotVersion = 0;
  const policy = () => cached;

  const snapshotApi = host.services?.snapshot;
  const snapshotStore = snapshotApi && typeof snapshotApi.store === 'function'
    ? snapshotApi.store({ id: 'token-budget.state.v1', schemaVersion: 1, maxVersions: 3, maxBytes: 12 * 1024 * 1024 })
    : null;

  if (snapshotApi && snapshotStore) {
    snapshotApi.provide(TOKEN_BUDGET_SNAPSHOT_CONTRACT, {
      current: () => snapshotStore.current(),
      version: (version: number) => snapshotStore.version(version),
    });
  }

  const publishWorkerSnapshot = async (snapshot: BudgetStateSnapshot) => {
    if (!snapshotStore) return;
    // Snapshot versions must strictly increase across process restarts too; combine with monotonic counter.
    snapshotVersion = Math.max(snapshotVersion + 1, snapshot.version + 1);
    const bytes = new TextEncoder().encode(JSON.stringify(snapshot));
    await snapshotStore.publish(snapshotVersion, bytes);
  };

  const refresh = async (preparing = false, syncWorkerSnapshot = false) => {
    const next = await publication(state, preparing);
    if (syncWorkerSnapshot && !preparing) {
      await publishWorkerSnapshot(next.value as unknown as BudgetStateSnapshot).catch(() => undefined);
    }
    cached = next;
  };

  let writes: Promise<unknown> = Promise.resolve();
  const serialize = <T>(operation: () => Promise<T>): Promise<T> => {
    const next = writes.catch(() => undefined).then(operation);
    writes = next;
    return next;
  };

  if (host.services?.rpc) {
    const handlers = Object.fromEntries(Object.keys(businessRpc.methods).map(method => [method, (payload: unknown, context: { callee: unknown }) => {
      if (!host.runAdmissionOperation) throw new Error('token-budget.host_admission_required');
      return host.runAdmissionOperation(method, payload, host.resolveRpcCallee?.(context.callee), async target => serialize(async () => {
        const result = await stateRpc(method, payload, { state, requestId: target.requestId, attemptId: target.attemptId, principal: target.principal });
        if (method === 'settle' || method === 'observe' || method === 'cancel') await refresh(false, true);
        return result;
      }));
    }]));
    host.services.rpc.publish(businessRpc, handlers as unknown as Parameters<typeof host.services.rpc.publish>[1]);
  }

  const validateReferences = async (rule: BudgetRule): Promise<boolean> => {
    const refs = collectRefs(rule);
    if (Object.keys(refs).length === 0) return true;
    if (!host.validateRoutingReferences) {
      if (refs.routeIds && host.validateRouteReferences) {
        return Boolean(await host.validateRouteReferences(refs.routeIds));
      }
      return false;
    }
    return Boolean(await host.validateRoutingReferences(refs));
  };

  return {
    // Only rule edits change ingress matching. Usage is evaluated from worker snapshots.
    settlementAffectsPolicy: false,
    policy,
    rpc: [],
    api: [
      {
        path: '/rules',
        methods: ['GET', 'POST'],
        handler: 'rules',
        async invoke(ctx) {
          if (ctx.request.method === 'GET') {
            const snapshot = cached.value as unknown as BudgetStateSnapshot;
            const rules = await listRules(state);
            return json({
              version: cached.version,
              active: ready,
              rules: rules.map(rule => summarizeRule(rule, snapshot)),
            });
          }
          if (!ready || host.signal.aborted) return json({ error: 'token-budget.inactive' }, 503);
          if (!ctx.subject) return json({ error: 'management_subject_required' }, 403);
          try {
            const body = await ctx.request.json();
            const rule = validateRule(body);
            if (await getRule(state, rule.id)) return json({ error: 'token-budget.rule_exists' }, 409);
            if (!await validateReferences(rule)) return json({ error: 'invalid_references' }, 422);
            return serialize(async () => {
              const saved = await upsertRule(state, rule, rule.id);
              await refresh(false, true);
              await host.publishPolicy?.(policy());
              return json({ version: policy().version, rule: summarizeRule(saved, cached.value as unknown as BudgetStateSnapshot) }, 201);
            });
          } catch (error) {
            return json({ error: error instanceof Error ? error.message : 'token-budget.rule_write_failed' }, 422);
          }
        },
      },
      {
        path: '/rules/:ruleId',
        methods: ['GET', 'PUT', 'DELETE'],
        handler: 'ruleItem',
        async invoke(ctx) {
          const pathname = new URL(ctx.request.url).pathname;
          let ruleId: string;
          try { ruleId = validateRuleId(decodeSegment(pathname, 0)); }
          catch { return json({ error: 'invalid_rule_id' }, 400); }
          if (ctx.request.method === 'GET') {
            const rule = await getRule(state, ruleId);
            if (!rule) return json({ error: 'not_found' }, 404);
            return json({
              version: cached.version,
              active: ready,
              rule: summarizeRule(rule, cached.value as unknown as BudgetStateSnapshot),
            });
          }
          if (!ready || host.signal.aborted) return json({ error: 'token-budget.inactive' }, 503);
          if (!ctx.subject) return json({ error: 'management_subject_required' }, 403);
          if (ctx.request.method === 'DELETE') {
            return serialize(async () => {
              const deleted = await deleteRule(state, ruleId);
              if (!deleted) return json({ error: 'not_found' }, 404);
              await refresh(false, true);
              await host.publishPolicy?.(policy());
              return json({ deleted: true, version: policy().version });
            });
          }
          try {
            const body = await ctx.request.json();
            const rule = validateRule(body, ruleId);
            if (!await validateReferences(rule)) return json({ error: 'invalid_references' }, 422);
            return serialize(async () => {
              const saved = await upsertRule(state, rule, ruleId);
              await refresh(false, true);
              await host.publishPolicy?.(policy());
              return json({ version: policy().version, rule: summarizeRule(saved, cached.value as unknown as BudgetStateSnapshot) });
            });
          } catch (error) {
            return json({ error: error instanceof Error ? error.message : 'token-budget.rule_write_failed' }, 422);
          }
        },
      },
      {
        path: '/rules/:ruleId/usage',
        methods: ['GET'],
        handler: 'ruleUsage',
        async invoke(ctx) {
          let ruleId: string;
          try { ruleId = validateRuleId(decodeSegment(new URL(ctx.request.url).pathname, 1)); }
          catch { return json({ error: 'invalid_rule_id' }, 400); }
          const usage = await readRuleUsage(state, ruleId);
          if (!usage) return json({ error: 'not_found' }, 404);
          return json({ version: cached.version, active: ready, ...usage });
        },
      },
      {
        path: '/conditions',
        methods: ['GET'],
        handler: 'listConditions',
        async invoke() {
          const snapshot = cached.value as unknown as BudgetStateSnapshot;
          const rules = await listRules(state);
          return json({
            items: rules.map(rule => {
              const summary = summarizeRule(rule, snapshot);
              return {
                plugin: 'token-budget',
                key: rule.id,
                label: rule.name,
                description: rule.description ?? '',
                expression: summary.conditionExpression,
                enabled: rule.enabled,
                status: summary.status,
              };
            }),
          });
        },
      },
      {
        path: '/keys/:keyId',
        methods: ['GET'],
        handler: 'keySummary',
        async invoke(ctx) {
          const keyId = decodeSegment(new URL(ctx.request.url).pathname, 0);
          if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(keyId)) return json({ error: 'invalid_key_id' }, 400);
          return json({ ...(await readKeySummary(state, keyId)), active: ready });
        },
      },
    ],
    async start() {
      if (host.signal.aborted) throw new Error('inactive');
      const existingSnapshot = await snapshotStore?.current().catch(() => null);
      if (existingSnapshot?.descriptor?.version !== undefined) {
        snapshotVersion = Math.max(snapshotVersion, existingSnapshot.descriptor.version);
      }
      const recover = () => serialize(async () => {
        await recoverPending(state);
        await refresh(false, true);
        await host.publishPolicy?.(policy());
      });
      if (host.afterActivation) {
        await refresh(true, false);
        host.afterActivation(recover);
      } else {
        await recover();
      }
      ready = true;
    },
    dispose() {
      ready = false;
    },
  };
}

export async function readResource(
  resource: string,
  keyId: string,
  state: Pick<NonNullable<ControlHostContext['durableState']>, 'get' | 'list'>,
) {
  if (resource !== 'api-key') throw new Error('resource_not_supported');
  const summary = await readKeySummary(state, keyId);
  return { value: summary.rules.map(entry => ({ id: entry.rule.id, name: entry.rule.name, status: entry.status })), usage: summary };
}

export { recoverUsage } from './ledger';
export { ruleMayMatchKey };
export default {
  supportsOnlinePreparation: true,
  createControl,
  readResource,
  offlineRecovery: { kind: 'plugin-state' as const, recover: recoverUsage },
};
