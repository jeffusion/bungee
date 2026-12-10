import { DEFAULT_PUBLICATION_POLICY, DEFAULT_WEBSOCKET_MAX_CONNECTIONS, DEFAULT_WEBSOCKET_MAX_MESSAGE_BYTES } from '@jeffusion/bungee-types';
import { admissionSetIdentity, admissionSetRetiredId, inPlaceAdmissionCompatible, parseAdmissionSet, type AdmissionSet, type AdmissionWorker } from './admission-set';
import type { RateLimitWorkerAuthorization, RateLimitWorkerIdentity } from '../rate-limit';
import { isLowercaseUuid } from '../config-storage/validation';
import type { TrustedServingTarget } from '../config-worker/private-transport';

export type AdmissionTransitionMode = 'replacement' | 'in_place';

export type LogicalRetiredAdmission = {
  readonly admission: AdmissionSet;
  readonly retired_id: string;
  readonly pending: number;
  readonly complete: boolean;
};

export type AdmissionRegistryStatus = {
  readonly active: AdmissionSet | null;
  readonly prepared: AdmissionSet | null;
  readonly retired: readonly AdmissionSet[];
  readonly logical_retired?: readonly LogicalRetiredAdmission[];
  readonly handoff?: { readonly retired_id: string; readonly pending: number; readonly complete: boolean; readonly remaining_ms: number } | null;
};

export class AdmissionRegistryError extends Error {
  readonly name = 'AdmissionRegistryError';
  constructor(readonly code: 'stale' | 'conflict' | 'missing' | 'frozen' | 'capacity' | 'busy', message: string) {
    super(message);
  }
}

const EMPTY: readonly AdmissionSet[] = Object.freeze([]);

export class IngressAdmissionRegistry {
  private readonly messagePolicyListeners = new Set<(maxMessageBytes: number) => void>();
  private active: AdmissionSet | null = null;
  private activeRetiredId: string | null = null;
  private activeMode: AdmissionTransitionMode | null = null;
  private activeRequestLoggingEnabled = false;
  private prepared: { readonly identity: string; readonly set: AdmissionSet; readonly handoffTimeoutMs: number;
    readonly requestLoggingEnabled: boolean; readonly mode: AdmissionTransitionMode } | null = null;
  private retired: readonly AdmissionSet[] = EMPTY;
  private logicalRetired: readonly AdmissionSet[] = EMPTY;
  private nextIndex = 0;
  private frozen = false;
  private readonly retiredCapacity = 2;
  private readonly logicalRetiredCapacity = 3;
  private readonly aborted = new Map<string, AdmissionSet>();
  private readonly releasedRetired = new Map<string, AdmissionSet>();
  private readonly releasedLogical = new Map<string, AdmissionSet>();
  private readonly pendingByAdmission = new Map<string, number>();
  private activeTransport = new AbortController();
  private handoff: { readonly retiredId: string; readonly deadline: number } | null = null;

  constructor(
    private readonly monotonicNow: () => number = () => performance.now(),
    private readonly ingressBootNonce?: string,
  ) {
    if (ingressBootNonce !== undefined && !isLowercaseUuid(ingressBootNonce)) {
      throw new AdmissionRegistryError('conflict', 'ingress boot nonce is invalid');
    }
  }

  setFrozen(frozen: boolean): void {
    this.frozen = frozen;
    if (frozen) this.prepared = null;
  }

  prepare(input: unknown, handoffTimeoutMs = DEFAULT_PUBLICATION_POLICY.drain_timeout_ms,
    requestLoggingEnabled = false, mode: AdmissionTransitionMode = 'replacement'): AdmissionSet {
    if (this.frozen) throw new AdmissionRegistryError('frozen', 'admission registry is frozen');
    if (mode !== 'replacement' && mode !== 'in_place') {
      throw new AdmissionRegistryError('conflict', 'admission transition mode is invalid');
    }
    if (!Number.isSafeInteger(handoffTimeoutMs) || handoffTimeoutMs <= 0 || handoffTimeoutMs > 2_147_483_000) {
      throw new AdmissionRegistryError('conflict', 'handoff timeout is invalid');
    }
    const set = parseAdmissionSet(input);
    if (typeof requestLoggingEnabled !== 'boolean' || (set.request_log_collector_entry !== undefined) !== requestLoggingEnabled) {
      throw new AdmissionRegistryError('conflict', 'request logging capability does not match prepared admission');
    }
    if (mode === 'in_place' && (this.active === null || this.activeRequestLoggingEnabled !== requestLoggingEnabled
      || !inPlaceAdmissionCompatible(this.active, set))) {
      throw new AdmissionRegistryError('conflict', 'in-place admission is not compatible with the active admission');
    }
    const identity = admissionSetIdentity(set);
    const activeSequence = this.active?.admission_sequence ?? 0;
    if (set.admission_sequence <= activeSequence) {
      throw new AdmissionRegistryError('stale', 'admission sequence is not newer than active');
    }
    if (this.prepared !== null) {
      if (this.prepared.identity === identity) {
        if (this.prepared.handoffTimeoutMs !== handoffTimeoutMs || this.prepared.mode !== mode) {
          throw new AdmissionRegistryError('conflict', 'prepared handoff timeout or transition mode conflicts');
        }
        return this.prepared.set;
      }
      if (set.admission_sequence <= this.prepared.set.admission_sequence) {
        throw new AdmissionRegistryError('conflict', 'prepared admission is newer or conflicts');
      }
    }
    this.prepared = Object.freeze({ identity, set, handoffTimeoutMs, requestLoggingEnabled, mode });
    return set;
  }

  commitTarget(input: unknown, mode: AdmissionTransitionMode = 'replacement'): AdmissionSet | null {
    if (this.frozen) throw new AdmissionRegistryError('frozen', 'admission registry is frozen');
    if (mode !== 'replacement' && mode !== 'in_place') {
      throw new AdmissionRegistryError('conflict', 'admission transition mode is invalid');
    }
    const set = parseAdmissionSet(input);
    const identity = admissionSetIdentity(set);
    if (this.active !== null && admissionSetIdentity(this.active) === identity) {
      if (this.activeMode !== mode) throw new AdmissionRegistryError('conflict', 'active admission was committed in a different transition mode');
      return null;
    }
    if (this.retired.some((candidate) => admissionSetIdentity(candidate) === identity)
      || this.releasedRetired.has(identity)) {
      if (mode !== 'replacement') throw new AdmissionRegistryError('conflict', 'admission is physically retired, not logically retired');
      return null;
    }
    if (this.logicalRetired.some((candidate) => admissionSetIdentity(candidate) === identity)
      || this.releasedLogical.has(identity)) {
      if (mode !== 'in_place') throw new AdmissionRegistryError('conflict', 'admission is logically retired, not physically retired');
      return null;
    }
    if (this.prepared === null || this.prepared.identity !== identity) {
      throw new AdmissionRegistryError('missing', 'commit identity does not match prepared admission');
    }
    if (this.prepared.mode !== mode) {
      throw new AdmissionRegistryError('conflict', 'prepared transition mode does not match the commit');
    }
    if (mode === 'in_place') {
      if (this.active === null || !inPlaceAdmissionCompatible(this.active, this.prepared.set)) {
        throw new AdmissionRegistryError('conflict', 'in-place admission is not compatible with the active admission');
      }
      if (this.logicalRetired.length >= this.logicalRetiredCapacity) {
        throw new AdmissionRegistryError('capacity', 'logically retired admission capacity is exhausted');
      }
    } else if (this.active !== null && this.retired.length >= this.retiredCapacity) {
      throw new AdmissionRegistryError('capacity', 'retired admission capacity is exhausted');
    }
    return this.prepared.set;
  }

  commit(input: unknown, prepareDataAdmission?: () => () => void, mode: AdmissionTransitionMode = 'replacement'): void {
    const set = this.commitTarget(input, mode);
    if (set === null) return;
    const prepared = this.prepared!;
    const old = this.active;
    const retiredId = this.activeRetiredId;
    const nextRetired = old === null ? this.retired : Object.freeze([old, ...this.retired]);
    const nextRetiredId = admissionSetRetiredId(prepared.set);
    const oldRetiredId = old === null ? null : retiredId ?? admissionSetRetiredId(old);
    let activateDataAdmission: (() => void) | undefined;
    try {
      activateDataAdmission = prepareDataAdmission?.();
    } catch (error) {
      this.abort(set);
      throw error;
    }
    // Native parser policy must be ready before this admission becomes observable.
    for (const listener of this.messagePolicyListeners) listener(set.websocket_max_message_bytes);
    const oldTransport = this.activeTransport;
    activateDataAdmission?.();
    if (mode === 'in_place') {
      // Same physical batch: the shared transport keeps serving every in-flight
      // logical version. No rotation and no drain deadline on the transport.
      this.handoff = { retiredId: oldRetiredId!, deadline: this.monotonicNow() + prepared.handoffTimeoutMs };
      this.active = prepared.set;
      this.activeRetiredId = nextRetiredId;
      this.activeMode = 'in_place';
      this.activeRequestLoggingEnabled = prepared.requestLoggingEnabled;
      this.logicalRetired = Object.freeze([old!, ...this.logicalRetired]);
      this.prepared = null;
      this.nextIndex = 0;
      return;
    }
    const handoff = oldRetiredId === null ? null : { retiredId: oldRetiredId, deadline: this.monotonicNow() + prepared.handoffTimeoutMs };
    this.active = prepared.set;
    this.activeTransport = new AbortController();
    this.activeRequestLoggingEnabled = prepared.requestLoggingEnabled;
    this.activeRetiredId = nextRetiredId;
    this.activeMode = 'replacement';
    this.handoff = handoff;
    this.prepared = null;
    this.nextIndex = 0;
    this.retired = nextRetired;
    if (handoff !== null) this.scheduleRetiredTransport(handoff.deadline, oldTransport);
  }

  private scheduleRetiredTransport(deadline: number, controller: AbortController): void {
    const delay = Math.max(0, Math.ceil(deadline - this.monotonicNow()));
    setTimeout(() => {
      if (this.monotonicNow() < deadline) this.scheduleRetiredTransport(deadline, controller);
      else controller.abort();
    }, delay).unref?.();
  }

  abort(input: unknown): void {
    if (this.frozen) throw new AdmissionRegistryError('frozen', 'admission registry is frozen');
    const set = parseAdmissionSet(input);
    const identity = admissionSetIdentity(set);
    if (this.prepared === null || this.prepared.identity !== identity) {
      if (this.aborted.has(identity)) return;
      throw new AdmissionRegistryError('missing', 'abort identity does not match prepared admission');
    }
    this.prepared = null;
    this.aborted.delete(identity);
    this.aborted.set(identity, set);
    while (this.aborted.size > this.retiredCapacity) this.aborted.delete(this.aborted.keys().next().value!);
  }

  releaseRetired(input: unknown): void {
    if (this.frozen) throw new AdmissionRegistryError('frozen', 'admission registry is frozen');
    const set = parseAdmissionSet(input);
    const identity = admissionSetIdentity(set);
    if (this.logicalRetired.some((candidate) => admissionSetIdentity(candidate) === identity)
      || this.releasedLogical.has(identity)) {
      throw new AdmissionRegistryError('conflict', 'admission is logically retired, not physically retired');
    }
    const index = this.retired.findIndex((candidate) => admissionSetIdentity(candidate) === identity);
    if (index < 0) {
      if (this.releasedRetired.has(identity)) return;
      throw new AdmissionRegistryError('missing', 'retired admission identity is unknown');
    }
    this.retired = Object.freeze(this.retired.filter((_, candidateIndex) => candidateIndex !== index));
    const retiredId = admissionSetRetiredId(set);
    if (this.handoff?.retiredId === retiredId) this.handoff = null;
    this.releasedRetired.delete(identity);
    this.releasedRetired.set(identity, set);
    while (this.releasedRetired.size > this.retiredCapacity) {
      this.releasedRetired.delete(this.releasedRetired.keys().next().value!);
    }
  }

  /**
   * Logical retirement only ends a configuration version on the same physical batch;
   * physical process exit is proven separately and released through releaseRetired.
   */
  releaseLogicalRetired(input: unknown): void {
    if (this.frozen) throw new AdmissionRegistryError('frozen', 'admission registry is frozen');
    const set = parseAdmissionSet(input);
    const identity = admissionSetIdentity(set);
    if (this.retired.some((candidate) => admissionSetIdentity(candidate) === identity)
      || this.releasedRetired.has(identity)) {
      throw new AdmissionRegistryError('conflict', 'admission is physically retired, not logically retired');
    }
    const index = this.logicalRetired.findIndex((candidate) => admissionSetIdentity(candidate) === identity);
    if (index < 0) {
      if (this.releasedLogical.has(identity)) return;
      throw new AdmissionRegistryError('missing', 'logically retired admission identity is unknown');
    }
    const retiredId = admissionSetRetiredId(set);
    const pending = this.pendingByAdmission.get(retiredId) ?? 0;
    if (pending > 0) {
      throw new AdmissionRegistryError('busy', 'logically retired admission still has pending requests');
    }
    this.logicalRetired = Object.freeze(this.logicalRetired.filter((_, candidateIndex) => candidateIndex !== index));
    if (this.handoff?.retiredId === retiredId) this.handoff = null;
    this.releasedLogical.delete(identity);
    this.releasedLogical.set(identity, set);
    while (this.releasedLogical.size > this.logicalRetiredCapacity) {
      this.releasedLogical.delete(this.releasedLogical.keys().next().value!);
    }
  }


  get websocketMaxConnections(): number | null {
    return this.active === null ? DEFAULT_WEBSOCKET_MAX_CONNECTIONS : this.active.websocket_max_connections;
  }

  subscribeWebSocketMessagePolicy(listener: (maxMessageBytes: number) => void): () => void {
    this.messagePolicyListeners.add(listener);
    return () => { this.messagePolicyListeners.delete(listener); };
  }

  get websocketMaxMessageBytes(): number {
    return this.active?.websocket_max_message_bytes ?? DEFAULT_WEBSOCKET_MAX_MESSAGE_BYTES;
  }

  get requestLoggingEnabled(): boolean {
    return this.activeRequestLoggingEnabled;
  }

  select(): AdmissionWorker | null {
    const snapshot = this.active;
    if (snapshot === null || snapshot.workers.length === 0) return null;
    const worker = snapshot.workers[this.nextIndex % snapshot.workers.length] ?? null;
    this.nextIndex = (this.nextIndex + 1) % snapshot.workers.length;
    return worker;
  }

  acquire(): {
    readonly worker: AdmissionWorker | null;
    readonly servingTarget?: TrustedServingTarget;
    readonly retirementSignal?: AbortSignal;
    release(): void;
  } {
    const set = this.active;
    const identity = this.activeRetiredId;
    if (set === null || identity === null || set.workers.length === 0) return { worker: null, release() {} };
    const worker = set.workers[this.nextIndex % set.workers.length] ?? null;
    this.nextIndex = (this.nextIndex + 1) % set.workers.length;
    if (worker === null) return { worker: null, release() {} };
    this.pendingByAdmission.set(identity, (this.pendingByAdmission.get(identity) ?? 0) + 1);
    let released = false;
    return {
      worker,
      servingTarget: Object.freeze({
        master_generation: worker.master_generation,
        worker_instance_id: worker.worker_instance_id,
        boot_nonce: worker.boot_nonce,
        worker_slot: worker.worker_slot,
        revision: set.revision,
        content_hash: set.content_hash,
        plugin_catalog_hash: set.plugin_catalog_hash,
        admission_sequence: set.admission_sequence,
        ...(this.ingressBootNonce === undefined ? {} : { ingress_boot_nonce: this.ingressBootNonce }),
      }),
      retirementSignal: this.activeTransport.signal,
      release: () => {
        if (released) return;
        released = true;
        const pending = this.pendingByAdmission.get(identity) ?? 0;
        if (pending <= 1) this.pendingByAdmission.delete(identity);
        else this.pendingByAdmission.set(identity, pending - 1);
      },
    };
  }

  /** Maps a signed rate-limit worker identity to the current admission state. */
  authorizeRateLimitWorker(worker: RateLimitWorkerIdentity): RateLimitWorkerAuthorization {
    const includes = (set: AdmissionSet | null): boolean => set?.workers.some((candidate) => (
      candidate.master_generation === worker.master_generation
      && candidate.worker_instance_id === worker.process_instance_id
      && candidate.boot_nonce === worker.boot_nonce
      && candidate.worker_slot === worker.worker_slot
    )) ?? false;
    if (includes(this.active)) return 'active';
    if (this.retired.some((set) => includes(set)) || this.logicalRetired.some((set) => includes(set))) return 'retired';
    if (includes(this.prepared?.set ?? null)) return 'prepared';
    return 'unknown';
  }

  status(): AdmissionRegistryStatus {
    const handoff = this.handoff;
    const remaining = handoff === null ? 0 : Math.max(0, Math.ceil(handoff.deadline - this.monotonicNow()));
    const pending = handoff === null ? 0 : this.pendingByAdmission.get(handoff.retiredId) ?? 0;
    return Object.freeze({
      active: this.active,
      prepared: this.prepared?.set ?? null,
      retired: this.retired,
      logical_retired: Object.freeze(this.logicalRetired.map((admission) => {
        const retired_id = admissionSetRetiredId(admission);
        const admissionPending = this.pendingByAdmission.get(retired_id) ?? 0;
        return Object.freeze({ admission, retired_id, pending: admissionPending, complete: admissionPending === 0 });
      })),
      handoff: handoff === null ? null : Object.freeze({
        retired_id: handoff.retiredId,
        pending,
        complete: pending === 0,
        remaining_ms: remaining,
      }),
    });
  }
}
