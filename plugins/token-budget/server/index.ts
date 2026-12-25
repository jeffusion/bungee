import { businessRpc } from './rpc';
import { definePlugin } from '@jeffusion/bungee-core/plugin';
import type {
  AdmissionDenial,
  AdmissionTarget,
  PluginConditionDemandInput,
  PluginConditionInput,
  PluginInitContext,
  TokenMeteringService,
  TokenMeteringResult,
  TokenPricingService,
} from '@jeffusion/bungee-core/plugin';
import {
  TOKEN_METERING_CONTRACT_VERSION,
  TOKEN_METERING_SERVICE_ID,
  TOKEN_PRICING_CONTRACT_VERSION,
  TOKEN_PRICING_SERVICE_ID,
} from '@jeffusion/bungee-core/plugin';
import {
  TOKEN_BUDGET_SNAPSHOT_CONTRACT,
  type BudgetAttemptSnapshot,
  type BudgetStateSnapshot,
} from '../contract';
import {
  conditionBodyDemand,
  decodeStateSnapshot,
  evaluateRuleCondition,
  extractRequestModel,
  evaluateRuleOutcome,
  validateRuleId,
} from './policy';

export { createIngress } from './policy';

export interface BudgetAttemptInput {
  target: AdmissionTarget;
  snapshot: BudgetAttemptSnapshot | null;
  body: unknown;
  observedMetering?: TokenMeteringResult;
  callBudget: (method: string, payload: unknown) => Promise<unknown>;
}

type BudgetMeteringService = TokenMeteringService & { drainRequest(requestId: string): Promise<void> };

export function createBudgetConsumer(
  service: Readonly<BudgetMeteringService>,
  pricing?: Readonly<TokenPricingService>,
  onSettled?: () => void,
) {
  return {
    async prepareAdmissionAttempt(input: BudgetAttemptInput) {
      const { target, snapshot, callBudget } = input;
      if (!snapshot || !snapshot.entries?.length) return {};
      if (snapshot.requestId !== target.requestId
        || snapshot.principal.domain !== target.principal.domain
        || snapshot.principal.keyId !== target.principal.keyId) {
        return { denial: { error: 'token-budget.invalid_grant', status: 503 } as AdmissionDenial };
      }
      const observed = input.observedMetering;
      if (!observed && input.body === undefined) return {};
      const settle = async (result: TokenMeteringResult) => {
        let costNanoUsd: number | null = null;
        try {
          const price = await pricing?.price(result);
          if (price && Number.isSafeInteger(price.costNanoUsd) && price.costNanoUsd! >= 0) {
            costNanoUsd = price.costNanoUsd;
          }
        } catch { /* A failed price remains explicitly unknown. */ }
        await callBudget(observed ? 'observe' : 'settle', {
          ...(observed && { snapshot }), result: JSON.parse(JSON.stringify(result)), costNanoUsd,
        });
        onSettled?.();
      };
      if (observed) {
        if (observed.requestId !== target.requestId || observed.attemptId !== target.attemptId
          || observed.routeId !== target.routeId || observed.upstreamId !== target.upstreamId) {
          return { denial: { error: 'token-budget.invalid_grant', status: 503 } as AdmissionDenial };
        }
        return { onResult: () => settle(observed) };
      }
      let settled = false;
      const unsubscribe = service.subscribe({
        requestId: target.requestId,
        required: true,
        onResult: async result => {
          if (result.attemptId !== target.attemptId) return;
          await settle(result);
          settled = true;
          unsubscribe();
        },
      });
      try {
        service.prepareRequest(target.requestId);
        const support = service.prepareAttempt({
          requestId: target.requestId,
          attemptId: target.attemptId,
          routeId: target.routeId,
          upstreamId: target.upstreamId,
          url: target.url,
          body: input.body,
        });
        if (!support.supported) {
          unsubscribe();
          return {};
        }
        await callBudget('prepare', { snapshot: { ...snapshot, attemptId: target.attemptId } });
      } catch {
        unsubscribe();
        return { denial: { error: 'token-budget.prepare_failed', status: 503 } as AdmissionDenial };
      }
      const cancel = async () => {
        await callBudget('cancel', { sent: false });
        unsubscribe();
      };
      return {
        cancel,
        async onResult(result: { sent: boolean; outcome: string; observationLost?: boolean }) {
          if (!result.sent) {
            await cancel();
            return;
          }
          await service.drainRequest(target.requestId);
          if (!settled) {
            await callBudget('settle', {
              result: {
                requestId: target.requestId,
                attemptId: target.attemptId,
                routeId: target.routeId,
                serviceIds: target.serviceIds,
                upstreamId: target.upstreamId,
                provider: 'unknown',
                inputSource: 'none',
                outputSource: 'none',
                inputAuthority: 'none',
                outputAuthority: 'none',
                complete: false,
                observationIncomplete: true,
                outcome: 'failed',
                finishedAtMs: Date.now(),
                settlementVersion: 1,
              },
              costNanoUsd: null,
            });
            unsubscribe();
            onSettled?.();
          }
        },
      };
    },
  };
}

const SNAPSHOT_POLL_INTERVAL_MS = 1_500;

export default definePlugin(class {
  static readonly admissionRpcContract = businessRpc;
  static readonly name = 'token-budget';
  static readonly version = '2.0.0';

  private consumer?: ReturnType<typeof createBudgetConsumer>;
  private stateSnapshot: BudgetStateSnapshot | null = null;
  private snapshotFailed = false;
  private syncNow?: () => void;
  private cleanup?: () => void;
  private boundConditionKeys: readonly string[] = [];

  constructor(private readonly config: Record<string, unknown> = {}) {}

  async init(ctx: PluginInitContext) {
    if (this.config.ruleIds !== undefined || (ctx.scope && ctx.scope.type !== 'global')) {
      const keys = this.config.ruleIds;
      if (!Array.isArray(keys) || !keys.length || new Set(keys).size !== keys.length) throw new Error('invalid_rule_ids');
      this.boundConditionKeys = Object.freeze(keys.map(validateRuleId));
      if (ctx.scope && ctx.scope.type !== 'global') return;
    }
    if (!ctx.services) throw new Error('token-budget requires token-metering');

    if (ctx.services.snapshot) {
      const snapshotView = ctx.services.snapshot.consume('token-budget', TOKEN_BUDGET_SNAPSHOT_CONTRACT);
      const apply = (read: ReturnType<typeof snapshotView.current>) => {
        if (!read) return;
        try {
          this.stateSnapshot = decodeStateSnapshot(read.bytes);
          this.snapshotFailed = false;
        } catch {
          this.snapshotFailed = true;
        }
      };
      const unsubscribe = snapshotView.onApplied(apply);
      this.cleanup = () => unsubscribe();
      const status = await snapshotView.sync(ctx.signal ? { signal: ctx.signal } : {});
      ctx.signal?.throwIfAborted();
      if (status === 'applied' || status === 'unchanged') apply(snapshotView.current());
      else if (status === 'failed' && !this.stateSnapshot) this.snapshotFailed = true;
      const stop = snapshotView.start({ intervalMs: SNAPSHOT_POLL_INTERVAL_MS });
      this.syncNow = () => { void snapshotView.sync().catch(() => undefined); };
      this.cleanup = () => { unsubscribe(); stop(); };
      ctx.services.onDispose(() => this.stopSync());
    }

    this.consumer = createBudgetConsumer(
      ctx.services.consume<BudgetMeteringService>('token-metering', TOKEN_METERING_SERVICE_ID, TOKEN_METERING_CONTRACT_VERSION),
      ctx.services.consume<TokenPricingService>('token-stats', TOKEN_PRICING_SERVICE_ID, TOKEN_PRICING_CONTRACT_VERSION),
      () => this.syncNow?.(),
    );
  }

  bodyRequirements(): import('@jeffusion/bungee-core/plugin').PluginBodyRequirements {
    return { request: 'none' };
  }

  register() {}

  resolveAdmissionModel(input: { url: string; body: unknown }): string | null {
    return extractRequestModel(input.url, input.body);
  }

  getBoundConditionKeys(): readonly string[] { return this.boundConditionKeys; }

  evaluateConditionOutcome(input: PluginConditionInput) {
    return evaluateRuleOutcome(this.stateSnapshot, input, this.snapshotFailed);
  }

  evaluateCondition(input: PluginConditionInput): boolean {
    return evaluateRuleCondition(this.stateSnapshot, input, this.snapshotFailed);
  }

  conditionBodyDemand(input: PluginConditionDemandInput): 'none' | 'json-read' {
    return conditionBodyDemand(this.stateSnapshot, input);
  }

  prepareAdmissionAttempt(input: Omit<BudgetAttemptInput, 'snapshot'> & { snapshot: unknown }) {
    if (!this.consumer) throw new Error('token-budget not ready');
    return this.consumer.prepareAdmissionAttempt({ ...input, snapshot: input.snapshot as BudgetAttemptSnapshot | null });
  }

  async onDestroy() {
    this.stopSync();
  }

  private stopSync() {
    this.cleanup?.();
    this.cleanup = undefined;
    this.syncNow = undefined;
  }
});
