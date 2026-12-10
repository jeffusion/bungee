import type { AppConfig } from '@jeffusion/bungee-types';
import type { RuntimeStateStore } from '../worker/state/runtime-state';
import type { BodySettlementOutcome } from '../gateway/body-observation-stream';

/**
 * Bounded set of serving versions one worker process holds at the same time.
 * Each slot owns exactly one configuration and one RuntimeStateStore, and only
 * request, websocket and auxiliary leases keep it alive. A slot is reclaimed
 * only when every counter reached zero and no lease reported an unclean
 * settlement.
 */

export const MAX_SERVING_VERSION_SLOTS = 4;

/** Retry idempotence history; bounded so a long-lived process cannot grow it. */
const BOUNDED_KEY_HISTORY = 64;

export type ServingVersionSlotState = 'prepared' | 'active' | 'handoff_draining' | 'draining';

export type ServingVersionTargetKey = {
  readonly revision: number;
  readonly content_hash: string;
  readonly plugin_catalog_hash: string;
};

export interface ServingVersionSlotTarget extends ServingVersionTargetKey {
  /** Present when the caller addresses one concrete ingress admission. */
  readonly admission_sequence?: number;
}

export interface ServingVersionSlotSnapshot {
  readonly revision: number;
  readonly content_hash: string;
  readonly plugin_catalog_hash: string;
  readonly state: ServingVersionSlotState;
  readonly admission_sequence: number | null;
  readonly active_requests: number;
  readonly active_websockets: number;
  readonly active_auxiliaries: number;
  readonly reclaim_blocked: boolean;
  readonly health_checks_active: number;
}

export type ServingVersionSlotErrorCode =
  | 'invalid_target'
  | 'capacity_exhausted'
  | 'slot_conflict'
  | 'slot_not_found'
  | 'invalid_transition'
  | 'slot_has_active_traffic'
  | 'slot_closed';

export class ServingVersionSlotError extends Error {
  readonly name = 'ServingVersionSlotError';

  constructor(readonly code: ServingVersionSlotErrorCode, message: string) {
    super(message);
    this.name = 'ServingVersionSlotError';
  }
}

export type ServingVersionLeaseKind = 'request' | 'websocket' | 'auxiliary';

export interface ServingVersionSlotEntry {
  readonly revision: number;
  readonly content_hash: string;
  readonly plugin_catalog_hash: string;
  readonly admission_sequence: number | null;
  /** `undefined` once the slot is reclaimed and no longer serves traffic. */
  readonly state: ServingVersionSlotState | undefined;
  /** Frozen serving configuration owned by this version. */
  readonly config: AppConfig;
  /** Immutable; created once per slot and never re-initialized in place. */
  readonly runtimeState: RuntimeStateStore;
  /**
   * Registers an auxiliary body owned by this version. Throws synchronously
   * once the slot stopped accepting, so a settlement can never be registered
   * after its slot was reclaimed.
   */
  readonly trackAuxiliary: (settlement: Promise<BodySettlementOutcome>) => void;
}

export interface ServingVersionLease {
  readonly slot: ServingVersionSlotEntry;
  readonly kind: ServingVersionLeaseKind;
  /** Idempotent; the first unclean outcome wins for the whole slot. */
  settle(outcome?: BodySettlementOutcome): void;
}

export type ServingVersionSlotReclaimOutcome = 'draining' | 'reclaimed' | 'reclaim_blocked';

type ServingVersionSlotRecord = {
  readonly id: number;
  readonly key: ServingVersionTargetKey;
  readonly exactKey: string;
  readonly admissionSequence: number | null;
  readonly config: AppConfig;
  readonly runtimeState: RuntimeStateStore;
  state: ServingVersionSlotState;
  requests: number;
  websockets: number;
  auxiliaries: number;
  reclaimBlocked: boolean;
  reclaimed: boolean;
};

function versionKeyOf(target: ServingVersionTargetKey): string {
  return JSON.stringify([target.revision, target.content_hash, target.plugin_catalog_hash]);
}

function exactKeyOf(target: ServingVersionSlotTarget): string {
  return JSON.stringify([target.revision, target.content_hash, target.plugin_catalog_hash,
    target.admission_sequence ?? null]);
}

function unboundKeyOf(target: ServingVersionTargetKey): string {
  return JSON.stringify([target.revision, target.content_hash, target.plugin_catalog_hash, null]);
}

function assertTarget(target: ServingVersionSlotTarget): void {
  if (!Number.isSafeInteger(target.revision) || target.revision < 1
    || typeof target.content_hash !== 'string' || target.content_hash.length === 0
    || typeof target.plugin_catalog_hash !== 'string' || target.plugin_catalog_hash.length === 0) {
    throw new ServingVersionSlotError('invalid_target', 'serving version target is invalid');
  }
  if (target.admission_sequence !== undefined
    && (!Number.isSafeInteger(target.admission_sequence) || target.admission_sequence < 1)) {
    throw new ServingVersionSlotError('invalid_target', 'serving version admission sequence is invalid');
  }
}

export interface PrepareServingVersionInput {
  readonly target: ServingVersionTargetKey;
  readonly config: AppConfig;
  readonly admission_sequence?: number;
  /** Called only after every check passed, so a refusal never creates a store. */
  readonly createRuntimeState: () => RuntimeStateStore;
}

export class ServingVersionSlotRegistry {
  private readonly slots = new Map<number, ServingVersionSlotRecord>();
  private readonly reclaimedKeys = new Set<string>();
  private readonly abortedKeys = new Set<string>();
  private readonly cleanupRuntimeState: (state: RuntimeStateStore) => void;
  private readonly maxSlots: number;
  private nextId = 1;
  private accepting = true;
  private closed = false;
  private auxiliaryWaiters: Array<() => void> = [];

  constructor(options: {
    readonly cleanupRuntimeState: (state: RuntimeStateStore) => void;
    readonly maxSlots?: number;
  }) {
    if (options.maxSlots !== undefined && (!Number.isSafeInteger(options.maxSlots)
      || options.maxSlots < 1 || options.maxSlots > MAX_SERVING_VERSION_SLOTS)) {
      throw new ServingVersionSlotError('invalid_target',
        `serving version slot capacity must be between 1 and ${MAX_SERVING_VERSION_SLOTS}`);
    }
    this.maxSlots = options.maxSlots ?? MAX_SERVING_VERSION_SLOTS;
    this.cleanupRuntimeState = options.cleanupRuntimeState;
  }

  /**
   * Installs the version this process was started for. Valid only on an empty
   * registry: the start command's version is the first live version, and a
   * later install would silently shadow it.
   */
  installActive(input: {
    readonly target: ServingVersionTargetKey;
    readonly config: AppConfig;
    readonly runtimeState: RuntimeStateStore;
  }): ServingVersionSlotEntry {
    assertTarget(input.target);
    if (this.slots.size > 0) {
      throw new ServingVersionSlotError('slot_conflict', 'serving version slots already hold a live version');
    }
    return this.entryFor(this.create(input.target, input.config, input.runtimeState, 'active', null));
  }

  /**
   * Prepares a candidate version without serving it and without enabling health
   * probes. Repeating the same target is idempotent; the same version with an
   * ambiguous admission sequence is a conflict, never a replacement, and a full
   * registry never evicts a live version to make room.
   */
  prepare(input: PrepareServingVersionInput): ServingVersionSlotEntry {
    const target: ServingVersionSlotTarget = { ...input.target,
      ...(input.admission_sequence === undefined ? {} : { admission_sequence: input.admission_sequence }) };
    assertTarget(target);
    this.assertAccepting();
    const versionKey = versionKeyOf(input.target);
    for (const record of this.slots.values()) {
      if (versionKey !== versionKeyOf(record.key)) continue;
      const matches = (input.admission_sequence ?? null) === record.admissionSequence;
      if (matches && record.state === 'prepared') return this.entryFor(record);
      throw new ServingVersionSlotError('slot_conflict', 'serving version target is already held by another slot');
    }
    if (this.slots.size >= this.maxSlots) {
      throw new ServingVersionSlotError('capacity_exhausted', 'no serving version slot is available');
    }
    const runtimeState = input.createRuntimeState();
    const record = this.create(input.target, input.config, runtimeState, 'prepared',
      input.admission_sequence ?? null);
    this.reclaimedKeys.delete(record.exactKey);
    this.abortedKeys.delete(record.exactKey);
    return this.entryFor(record);
  }

  /**
   * Promotes the prepared version and retires probing on every previously
   * active version. Promoting an already active version is idempotent.
   */
  promote(target: ServingVersionSlotTarget): ServingVersionSlotEntry {
    const record = this.live(target);
    if (record === null) {
      throw new ServingVersionSlotError('slot_not_found', 'serving version is not held by this process');
    }
    if (record.state === 'active') return this.entryFor(record);
    if (record.state !== 'prepared') {
      throw new ServingVersionSlotError('invalid_transition', 'only a prepared version can be promoted');
    }
    this.assertAccepting();
    for (const other of this.slots.values()) {
      if (other === record || other.state !== 'active') continue;
      other.state = 'handoff_draining';
      other.runtimeState.stopHealthChecks();
    }
    record.state = 'active';
    record.runtimeState.startHealthChecks();
    return this.entryFor(record);
  }

  /**
   * Seals a handed-off version: it stops accepting new leases, and is reclaimed
   * once every accepted request, websocket and auxiliary body settled cleanly.
   */
  seal(target: ServingVersionSlotTarget): ServingVersionSlotReclaimOutcome {
    const record = this.live(target);
    if (record === null) {
      if (this.reclaimedKeys.has(exactKeyOf(target))
        || (target.admission_sequence !== undefined
          && !this.liveCandidates(target).some(candidate => candidate.admissionSequence !== null)
          && this.reclaimedKeys.has(unboundKeyOf(target)))) {
        return 'reclaimed';
      }
      throw new ServingVersionSlotError('slot_not_found', 'serving version is not held by this process');
    }
    if (record.state !== 'handoff_draining' && record.state !== 'draining') {
      throw new ServingVersionSlotError('invalid_transition', 'only a handed-off version can be sealed');
    }
    record.state = 'draining';
    record.runtimeState.stopHealthChecks();
    return this.reclaim(record);
  }

  /** Discards a prepared version that will never be promoted. */
  abortPrepared(target: ServingVersionSlotTarget): void {
    const record = this.live(target);
    if (record === null) {
      if (this.abortedKeys.has(exactKeyOf(target))) return;
      throw new ServingVersionSlotError('slot_not_found', 'serving version is not held by this process');
    }
    if (record.state !== 'prepared') {
      throw new ServingVersionSlotError('invalid_transition', 'only a prepared version can be aborted');
    }
    if (this.hasActiveTraffic(record) || record.reclaimBlocked) {
      throw new ServingVersionSlotError('slot_has_active_traffic', 'prepared version still owns traffic');
    }
    try {
      this.cleanupRuntimeState(record.runtimeState);
    } catch (error) {
      record.reclaimBlocked = true;
      throw error;
    }
    this.retire(record);
    this.remember(this.abortedKeys, record.exactKey);
  }

  /**
   * Takes one lease on the exact version. A request carrying an admission
   * sequence may fall back to the initial version that was never bound to one;
   * a sequence-bound version never accepts a missing or different sequence.
   */
  acquire(target: ServingVersionSlotTarget, kind: ServingVersionLeaseKind): ServingVersionLease | null {
    assertTarget(target);
    const record = this.matchRequest(target);
    if (record === null || record.state === 'draining') return null;
    if (kind === 'request') record.requests += 1;
    else if (kind === 'websocket') record.websockets += 1;
    else record.auxiliaries += 1;
    let settled = false;
    return {
      slot: this.entryFor(record),
      kind,
      settle: (outcome?: BodySettlementOutcome) => {
        if (settled) return;
        settled = true;
        if (kind === 'request') record.requests = Math.max(0, record.requests - 1);
        else if (kind === 'websocket') record.websockets = Math.max(0, record.websockets - 1);
        else record.auxiliaries = Math.max(0, record.auxiliaries - 1);
        if (outcome !== undefined && !outcome.clean) record.reclaimBlocked = true;
        this.releaseWaiters();
        this.reclaim(record);
      },
    };
  }

  /**
   * Resolves the store for a runtime snapshot request. Sequence-addressed
   * lookups are exact with a fallback to the initial unbound version; an
   * unaddressed lookup prefers the active version and then a unique live one.
   */
  resolveRuntimeState(target: ServingVersionSlotTarget): RuntimeStateStore | null {
    if (!Number.isSafeInteger(target.revision) || target.revision < 1
      || typeof target.content_hash !== 'string' || typeof target.plugin_catalog_hash !== 'string') return null;
    if (target.admission_sequence !== undefined
      && (!Number.isSafeInteger(target.admission_sequence) || target.admission_sequence < 1)) return null;
    const candidates = this.liveCandidates(target);
    if (target.admission_sequence !== undefined) {
      const exact = candidates.find(record => record.admissionSequence === target.admission_sequence);
      return (exact ?? candidates.find(record => record.admissionSequence === null))?.runtimeState ?? null;
    }
    const active = candidates.find(record => record.state === 'active');
    if (active !== undefined) return active.runtimeState;
    return candidates.length === 1 ? candidates[0].runtimeState : null;
  }

  /** No new version may be prepared or promoted; existing leases keep draining. */
  stopAccepting(): void {
    this.accepting = false;
    for (const record of this.slots.values()) record.runtimeState.stopHealthChecks();
  }

  /** Waits until every auxiliary body owned by any version settled. */
  async waitForAuxiliaries(): Promise<void> {
    while (this.totalAuxiliaries() > 0) {
      await new Promise<void>(resolve => { this.auxiliaryWaiters.push(resolve); });
    }
  }

  listSnapshots(): readonly ServingVersionSlotSnapshot[] {
    return [...this.slots.values()].map(record => Object.freeze({
      revision: record.key.revision,
      content_hash: record.key.content_hash,
      plugin_catalog_hash: record.key.plugin_catalog_hash,
      state: record.state,
      admission_sequence: record.admissionSequence,
      active_requests: record.requests,
      active_websockets: record.websockets,
      active_auxiliaries: record.auxiliaries,
      reclaim_blocked: record.reclaimBlocked,
      health_checks_active: record.runtimeState.getActiveSchedulerCount(),
    }));
  }

  /** Terminal cleanup for every version this process still holds. */
  cleanupAll(): void {
    this.closed = true;
    this.accepting = false;
    const errors: unknown[] = [];
    const records = [...this.slots.values()];
    this.slots.clear();
    for (const record of records) {
      record.reclaimed = true;
      record.runtimeState.stopHealthChecks();
      try { this.cleanupRuntimeState(record.runtimeState); } catch (error) { errors.push(error); }
    }
    this.releaseWaiters();
    if (errors.length > 0) throw new AggregateError(errors, 'serving version slot cleanup failed');
  }

  private create(
    target: ServingVersionTargetKey,
    config: AppConfig,
    runtimeState: RuntimeStateStore,
    state: ServingVersionSlotState,
    admissionSequence: number | null,
  ): ServingVersionSlotRecord {
    const key = Object.freeze({
      revision: target.revision,
      content_hash: target.content_hash,
      plugin_catalog_hash: target.plugin_catalog_hash,
    });
    const record: ServingVersionSlotRecord = {
      id: this.nextId++,
      key,
      exactKey: exactKeyOf({ ...key, ...(admissionSequence === null ? {} : { admission_sequence: admissionSequence }) }),
      admissionSequence,
      config,
      runtimeState,
      state,
      requests: 0,
      websockets: 0,
      auxiliaries: 0,
      reclaimBlocked: false,
      reclaimed: false,
    };
    this.slots.set(record.id, record);
    return record;
  }

  private entryFor(record: ServingVersionSlotRecord): ServingVersionSlotEntry {
    return Object.freeze({
      revision: record.key.revision,
      content_hash: record.key.content_hash,
      plugin_catalog_hash: record.key.plugin_catalog_hash,
      admission_sequence: record.admissionSequence,
      get state() { return record.reclaimed ? undefined : record.state; },
      config: record.config,
      runtimeState: record.runtimeState,
      trackAuxiliary: (settlement: Promise<BodySettlementOutcome>) => { this.trackAuxiliary(record, settlement); },
    });
  }

  private trackAuxiliary(record: ServingVersionSlotRecord, settlement: Promise<BodySettlementOutcome>): void {
    if (this.closed || record.reclaimed || record.state === 'draining') {
      throw new ServingVersionSlotError('slot_closed', 'serving version no longer accepts auxiliary settlement');
    }
    record.auxiliaries += 1;
    let settled = false;
    const release = (outcome?: BodySettlementOutcome) => {
      if (settled) return;
      settled = true;
      record.auxiliaries = Math.max(0, record.auxiliaries - 1);
      if (outcome === undefined || !outcome.clean) record.reclaimBlocked = true;
      this.releaseWaiters();
      this.reclaim(record);
    };
    void settlement.then(outcome => release(outcome), () => release(undefined));
  }

  private liveCandidates(target: ServingVersionTargetKey): ServingVersionSlotRecord[] {
    const versionKey = versionKeyOf(target);
    return [...this.slots.values()].filter(record => versionKeyOf(record.key) === versionKey);
  }

  /** Exact sequence first, then the initial unbound version; never a wrong sequence. */
  private matchRequest(target: ServingVersionSlotTarget): ServingVersionSlotRecord | null {
    const candidates = this.liveCandidates(target);
    if (target.admission_sequence !== undefined) {
      const exact = candidates.find(record => record.admissionSequence === target.admission_sequence);
      if (exact !== undefined) return exact;
    }
    return candidates.find(record => record.admissionSequence === null) ?? null;
  }

  /** Mutation target: an unaddressed call never silently selects a bound version. */
  private live(target: ServingVersionSlotTarget): ServingVersionSlotRecord | null {
    assertTarget(target);
    const candidates = this.liveCandidates(target);
    if (target.admission_sequence !== undefined) {
      return candidates.find(record => record.admissionSequence === target.admission_sequence)
        ?? candidates.find(record => record.admissionSequence === null) ?? null;
    }
    return candidates.find(record => record.admissionSequence === null) ?? null;
  }

  private reclaim(record: ServingVersionSlotRecord): ServingVersionSlotReclaimOutcome {
    if (record.reclaimed) return 'reclaimed';
    if (record.state !== 'draining') return 'draining';
    if (record.reclaimBlocked) return 'reclaim_blocked';
    if (this.hasActiveTraffic(record)) return 'draining';
    try {
      // Cleanup runs before the slot is marked reclaimed: a released version
      // must never look reclaimed while its resources are still owned.
      this.cleanupRuntimeState(record.runtimeState);
    } catch {
      record.reclaimBlocked = true;
      return 'reclaim_blocked';
    }
    this.retire(record);
    this.remember(this.reclaimedKeys, record.exactKey);
    return 'reclaimed';
  }

  private hasActiveTraffic(record: ServingVersionSlotRecord): boolean {
    return record.requests > 0 || record.websockets > 0 || record.auxiliaries > 0;
  }

  private retire(record: ServingVersionSlotRecord): void {
    record.reclaimed = true;
    this.slots.delete(record.id);
    this.releaseWaiters();
  }

  private releaseWaiters(): void {
    if (this.totalAuxiliaries() > 0) return;
    for (const waiter of this.auxiliaryWaiters.splice(0)) waiter();
  }

  private totalAuxiliaries(): number {
    let total = 0;
    for (const record of this.slots.values()) total += record.auxiliaries;
    return total;
  }

  private assertAccepting(): void {
    if (this.closed || !this.accepting) {
      throw new ServingVersionSlotError('slot_closed', 'serving version slots stopped accepting changes');
    }
  }

  private remember(history: Set<string>, key: string): void {
    history.add(key);
    while (history.size > BOUNDED_KEY_HISTORY) {
      const oldest = history.values().next().value;
      if (oldest === undefined) return;
      history.delete(oldest);
    }
  }
}
