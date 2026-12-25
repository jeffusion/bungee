import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { ANONYMOUS_PRINCIPAL } from '@jeffusion/bungee-core/plugin';
import { DataAdmissionHost } from '../../../../packages/core/src/data-admission/host';
import { PLUGIN_DURABLE_STATE_SCHEMA_SQL, PluginDurableStateStore } from '../../../../packages/core/src/plugin-durable-state';
import { createControl } from '../../server/control';
import { createIngress, evaluateRuleOutcome, validateStateSnapshot } from '../../server/policy';
import { bucketRecordKey, publication, recoverPending, stateRpc, upsertRule } from '../../server/ledger';

test('prepare/cancel preserve admission version; settlement, failover beforeAttempt, and recovery advance it', async () => {
  const db = new Database(':memory:');
  db.exec(PLUGIN_DURABLE_STATE_SCHEMA_SQL);
  try {
    const state = new PluginDurableStateStore(db).forNamespace('token-budget');
    await upsertRule(state, {
      id: 'ep-a-limit',
      name: 'Endpoint A',
      enabled: true,
      match: { endpoints: ['ep-a'] },
      subject: { scope: 'all' },
      unit: 'tokens',
      mode: 'monthly',
      limit: 100,

    });
    await upsertRule(state, {
      id: 'ep-b-limit',
      name: 'Endpoint B',
      enabled: true,
      match: { endpoints: ['ep-b'] },
      subject: { scope: 'all' },
      unit: 'tokens',
      mode: 'monthly',
      limit: 200,

    });
    const worker = { role: 'worker' as const, master_generation: 'master', process_instance_id: 'worker', boot_nonce: 'nonce', worker_slot: 0 };
    const host = new DataAdmissionHost({
      authorizeWorker: () => 'active',
      catalogHash: () => 'catalog',
      loadPlugin: async () => ({ createIngress }),
    });
    let hostVersion = 0;
    let publications = 0;
    const publishPolicy = async (policy: any) => {
      publications++;
      await host.publish({
        version: ++hostVersion,
        plugins: [{ name: 'token-budget', entry: 'budget', catalogHash: 'catalog', policy: policy.value }],
      });
    };
    const control = createControl({ signal: new AbortController().signal, durableState: state, publishPolicy } as any);
    await control.start();
    const initial = (await publication(state)).version;

    const targetA = {
      requestId: 'r0', attemptId: 'a0', principal: ANONYMOUS_PRINCIPAL,
      routeId: 'route', serviceId: null, serviceIds: [], upstreamId: 'ep-a',
      url: 'https://example.test', model: 'm', clientModel: 'm', now: Date.now(),
    };
    const preview = host.admit(targetA, worker, true);
    const bucketCas = (await state.get(bucketRecordKey('ep-a-limit', 'global')))?.version ?? 0;
    await stateRpc('prepare', { snapshot: preview.snapshots['token-budget'] }, { state, ...targetA });
    expect((await state.get(bucketRecordKey('ep-a-limit', 'global')))!.version).toBeGreaterThan(bucketCas);
    expect((await publication(state)).version).toBe(initial);
    expect(publications).toBe(1);

    host.admit(targetA, worker, false, preview.version);

    // Failover attempt switching to ep-b recomputes attempt snapshot via beforeAttempt
    const targetB = { ...targetA, attemptId: 'a1', upstreamId: 'ep-b' };
    const failoverGrant = host.beforeAttempt(targetB, worker);
    expect((failoverGrant.snapshots['token-budget'] as any).entries.map((e: any) => e.ruleId)).toEqual(['ep-b-limit']);

    await stateRpc('cancel', { sent: false }, { state, ...targetA });
    expect((await publication(state)).version).toBe(initial);

    await stateRpc('prepare', { snapshot: failoverGrant.snapshots['token-budget'] }, { state, ...targetB });
    await stateRpc('settle', {
      result: {
        requestId: 'r0', attemptId: 'a1', routeId: 'route', serviceIds: [], upstreamId: 'ep-b',
        provider: 'test', inputTokens: 10, outputTokens: 20, inputSource: 'official', outputSource: 'official',
        inputAuthority: 'official', outputAuthority: 'official', complete: true, observationIncomplete: false,
        outcome: 'completed', finishedAtMs: Date.now(), settlementVersion: 1,
      },
      costNanoUsd: 1000,
    }, { state, ...targetB });
    await publishPolicy(await publication(state));
    expect((await publication(state)).version).toBe(initial + 1);
    expect((await state.get(bucketRecordKey('ep-b-limit', 'global')) as any).value.cumulative).toBe(30);

    // Cold-start recovery advances version and makes its condition unavailable
    const pending = { ...targetA, requestId: 'lost', attemptId: 'lost-a' };
    const next = host.admit(pending, worker, true);
    await stateRpc('prepare', { snapshot: next.snapshots['token-budget'] }, { state, ...pending });
    const beforeRecovery = (await publication(state)).version;
    await recoverPending(state);
    expect((await publication(state)).version).toBe(beforeRecovery + 1);
    const snapshot = validateStateSnapshot((await publication(state)).value);
    expect((snapshot.buckets.find(bucket => bucket.ruleId === 'ep-a-limit'))?.hasUnknownTokens).toBe(true);
    expect(evaluateRuleOutcome(snapshot, {
      key: 'ep-a-limit', routeId: pending.routeId, serviceIds: [], candidateKind: 'endpoint', candidateId: pending.upstreamId,
      principal: pending.principal, url: { protocol: 'https:', host: 'example.test', pathname: '/', search: '' },
      method: 'POST', body: undefined, headers: {}, now: Date.UTC(2027, 0, 1),
    })).toEqual({ allowed: true });
  } finally {
    db.close();
  }
});
