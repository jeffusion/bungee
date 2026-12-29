import { verifyInternalAnonymousAdmission, type InternalAnonymousProof, verifyObservation, type ObservationProof, type ObservationScope } from '../data-admission/rpc';
import type { CandidateDataAdmission, DataAdmissionPublication } from '../data-admission/host';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { armProcessLifetimeGuard, parseProcessLifetimeHeldAck, PROCESS_LIFETIME_GUARD_ENV } from '../supervision/process-lifetime-guard';
import { spawn as spawnChild, type ChildProcess } from 'node:child_process';
import { clearDaemonBootstrapEnvironment, DAEMON_BOOTSTRAP_ENV_NAMES } from '../daemon-control/bootstrap';
import { DAEMON_PROCESS_IDENTITY_MARKER_PREFIX, DEFAULT_PUBLICATION_POLICY, DEFAULT_WEBSOCKET_MAX_CONNECTIONS, DEFAULT_WEBSOCKET_MAX_MESSAGE_BYTES, MAX_WEBSOCKET_MAX_MESSAGE_BYTES, type Sha256Digest } from '@jeffusion/bungee-types';
import { validateDigest } from '../config-storage/repository-validation';
import { isLowercaseUuid } from '../config-storage/validation';
import type { PreparedWorkerAdmission, ServingConfigWorker, WorkerAdmissionController } from '../config-publication';
import { admissionSetIdentity, admissionSetRetiredId, inPlaceAdmissionCompatible, type AdmissionSet } from './admission-set';
import type { AdmissionTransitionMode } from './admission-registry';
import { canonicalJson, canonicalJsonEquals } from '../config-storage/content-hash';
import {
  deriveSupervisionProcessKey,
  serializeSupervisionCredential,
  type ControllerAuthority,
  type ProcessIdentity,
  type SupervisionProcessCredential,
  type SupervisionRootKeyMaterial,
} from '../supervision';
import {
  discoverIngressIdentity,
  IngressDiscoveryError,
  IngressControllerClient,
  type IngressHandoffStatus,
  type IngressStatusPayload,
} from './supervision-http';
import { SupervisionProtocolError } from '../supervision';
import {
  captureProcessIdentity,
  probeProcessIdentity,
  type CapturedProcessIdentity,
  type ProcessIdentityProbe,
} from '../master-runtime/process-identity';
import type { SupervisedWorkerRateLimitSession } from '../config-worker/process-environment';
import { recordShutdownFailure, shutdownElapsedMs, type ShutdownEvidence } from '../master-runtime/shutdown-diagnostics';

type PreparedIngressAdmission = PreparedWorkerAdmission & { commit(dataAdmission?: CandidateDataAdmission): Promise<void> };

export type PrepareInPlaceAdmissionOptions = {
  readonly workers: readonly ServingConfigWorker[];
  readonly signal?: AbortSignal;
  readonly handoffTimeoutMs?: number;
  readonly websocketMaxConnections?: number | null;
  readonly websocketMaxMessageBytes?: number;
  readonly requestLogCollectorEntry?: string;
  readonly preparedPolicy?: CandidateDataAdmission;
  readonly admissionSequence?: number;
};

export type PreparedInPlaceIngressAdmission = {
  readonly admission: AdmissionSet;
  readonly previousActive: AdmissionSet;
  readonly ingressIdentity: ProcessIdentity;
  commit(dataAdmission?: CandidateDataAdmission): Promise<void>;
  abort(): Promise<void>;
  handoffStatus(): Promise<IngressHandoffStatus | null>;
  releaseLogicalRetired(): Promise<void>;
};

export type MasterIngressControllerOptions = {
  readonly rootKey: SupervisionRootKeyMaterial;
  readonly instanceId: string;
  readonly controllerId: string;
  readonly controllerEpoch: number;
  readonly controlPort: number;
  readonly publicHost: string;
  readonly publicPort: number;
  readonly instanceLockPath: string;
  readonly accessLogDbPath?: string;
  readonly transportSecret: string;
  readonly executable: string;
  readonly entry: string;
  readonly cwd: string;
  readonly startupTimeoutMs?: number;
  readonly leaseDurationMs?: number;
  readonly now?: () => number;
  readonly monotonicNow?: () => number;
  readonly spawn?: typeof spawnChild;
  readonly environment?: Readonly<NodeJS.ProcessEnv>;
  readonly fetch?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  readonly onRecovered?: (event: MasterIngressRecoveryEvent) => Promise<MasterIngressRecoveryResult | void>
    | MasterIngressRecoveryResult | void;
  readonly onNewBootAccepted?: (event: Extract<MasterIngressRecoveryEvent, { readonly kind: 'new_boot' }>) => void;
  readonly onAdmissionResolved?: (event: { readonly target: AdmissionSet; readonly outcome: 'committed' | 'not_committed'; readonly previousActive: AdmissionSet | null }) => Promise<void> | void;
  /** Injectable exact-process OS operations; production defaults to the real capture/probe primitive. */
  readonly processIdentity?: IngressProcessIdentityControl;
  /** Sleep used between shutdown exit probes; injectable for unit tests. */
  readonly probeSleep?: (ms: number) => Promise<void>;
};

/**
 * Exact OS-level process operations over the ingress PID. The PID is trusted only from the
 * authenticated signed status body; capture proves the OS process carries the identity
 * marker before any attach is accepted, and probe is the only shutdown exit evidence.
 */
export type IngressProcessIdentityControl = Readonly<{
  readonly capture: (pid: number, processInstanceId: string) => Promise<CapturedProcessIdentity>;
  readonly probe: (expected: CapturedProcessIdentity) => Promise<ProcessIdentityProbe>;
}>;

const DEFAULT_INGRESS_PROCESS_IDENTITY: IngressProcessIdentityControl = {
  capture: (pid, processInstanceId) => captureProcessIdentity(pid, processInstanceId),
  probe: (expected) => probeProcessIdentity(expected),
};

export type MasterIngressControllerState = 'attached' | 'control_recovering' | 'stopped';
export type MasterIngressControllerOrigin = 'adopted' | 'spawned';
export type MasterIngressMutationReadinessReason =
  | 'not_attached'
  | 'authority_mismatch'
  | 'lease_margin'
  | 'active_missing'
  | 'prepared_pending'
  | 'retired_pending'
  | 'retired_release_pending'
  | 'active_operation'
  | 'active_revision_mismatch'
  | 'active_content_mismatch'
  | 'plugin_catalog_mismatch';
export type MasterIngressMutationReadiness =
  | { readonly ready: true }
  | { readonly ready: false; readonly reason: MasterIngressMutationReadinessReason };
export type MasterIngressMutationReadinessEvidence = {
  readonly revision: number;
  readonly content_hash: string;
  readonly plugin_catalog_hash: string;
  readonly hasActiveOperation: boolean;
};
export type MasterIngressRecoveryResult = 'complete' | 'retryable' | 'fatal';
export type IngressBootRecoveryToken = number;
export type MasterIngressStartupFailureDisposition =
  | {
    readonly kind: 'preserved';
    readonly origin: MasterIngressControllerOrigin | null;
    readonly evidence: {
      readonly registry: IngressStatusPayload['registry'] | null;
      readonly statusRefreshed: boolean;
      readonly pendingAdmission: boolean;
      readonly uncertainAdmission: boolean;
      readonly pendingRetiredRelease: boolean;
      readonly reason: 'adopted' | 'active' | 'prepared' | 'uncertain' | 'status_unavailable' | 'unowned';
    };
  }
  | {
    readonly kind: 'shutdown_safe_empty';
    readonly origin: 'spawned';
    readonly evidence: {
      readonly registry: IngressStatusPayload['registry'];
      readonly statusRefreshed: true;
      readonly pendingAdmission: false;
      readonly uncertainAdmission: false;
      readonly pendingRetiredRelease: false;
    };
  };
function immutableRegistry(registry: IngressStatusPayload['registry'] | null): IngressStatusPayload['registry'] | null {
  const immutableAdmission = (set: AdmissionSet | null): AdmissionSet | null => set === null ? null : Object.freeze({
    ...set,
    workers: Object.freeze(set.workers.map((worker) => Object.freeze({ ...worker }))),
  });
  return registry === null ? null : Object.freeze({
    active: immutableAdmission(registry.active),
    prepared: immutableAdmission(registry.prepared),
    retired: Object.freeze(registry.retired.map((set) => immutableAdmission(set)!)),
    ...(registry.logical_retired === undefined ? {} : {
      logical_retired: Object.freeze(registry.logical_retired.map((entry) => Object.freeze({
        ...entry, admission: immutableAdmission(entry.admission)!,
      }))),
    }),
  });
}

export type MasterIngressRecoveryEvent =
  | { readonly kind: 'same_boot'; readonly token?: IngressBootRecoveryToken }
  | { readonly kind: 'new_boot'; readonly previous: ProcessIdentity; readonly current: ProcessIdentity; readonly token: IngressBootRecoveryToken };
const DISCOVERY_TIMEOUT_MS = 250;

export class MasterIngressControllerError extends Error {
  readonly name = 'MasterIngressControllerError';
  constructor(readonly code: 'control_recovering' | 'outcome_unknown' | 'admission_not_committed' | 'not_attached' | 'unavailable' | 'invalid_options' | 'stale_boot', message: string, options?: { readonly cause?: unknown }) {
    super(message, options);
  }
}

type AdmissionHandleScope = {
  readonly boot: number;
  connection: number;
  readonly lifecycle: number;
};

type RecoveryControlResult = {
  readonly recovered: boolean;
  readonly event: 'new_boot' | 'same_boot' | null;
};

function requirePositive(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) throw new MasterIngressControllerError('invalid_options', `${name} must be positive`);
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw signal.reason ?? new MasterIngressControllerError('control_recovering', 'ingress admission was cancelled');
}

type QueueTask<Result> = {
  readonly result: Promise<Result>;
  readonly quiesced: Promise<void>;
  readonly signal: AbortSignal;
};

export class MasterIngressController implements WorkerAdmissionController {
  private readonly spawn: typeof spawnChild;
  private readonly startupTimeoutMs: number;
  private readonly leaseDurationMs: number;
  private readonly now: () => number;
  private readonly monotonicNow: () => number;
  private authority: ControllerAuthority;
  private client: IngressControllerClient | null = null;
  private child: ChildProcess | null = null;
  private queue: Promise<void> = Promise.resolve();
  private queueGeneration = 0;
  private queueGenerationController = new AbortController();
  private leaseTimer: ReturnType<typeof setTimeout> | null = null;
  private recoveryTimerScheduled = false;
  private recoveryAttempt = 0;
  private sequence = 1;
  private admissionSequence = 0;
  private state: MasterIngressControllerState = 'stopped';
  private ingressOrigin: MasterIngressControllerOrigin | null = null;
  private disconnected = true;
  private recoveryCallbackRunning = false;
  private recoveryCallbackPending = false;
  private childCredential: SupervisionProcessCredential;
  private readonly fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  private readonly stateListeners = new Set<(state: MasterIngressControllerState) => void>();
  private readonly eligibilityListeners = new Set<() => void>();
  private pendingAdmission: { readonly fingerprint: string; readonly promise: Promise<PreparedIngressAdmission> } | null = null;
  private trustedStatus: IngressStatusPayload | null = null;
  private leaseDeadline = 0;
  private trustedStatusAt = -1;
  private trustedStatusAuthority: ControllerAuthority | null = null;
  /** Set only after a challenge/attach exchange and a signed status response. */
  private authenticatedIngressIdentity: import('../supervision').ProcessIdentity | null = null;
  /** Exact OS identity captured from the authenticated status pid; the only shutdown-probe baseline. */
  private capturedIngressIdentity: CapturedProcessIdentity | null = null;
  private readonly identityControl: IngressProcessIdentityControl;
  private readonly probeSleep: (ms: number) => Promise<void>;
  private readonly probeIntervalMs: number;
  private pendingRetiredRelease: { readonly identity: string; readonly set: AdmissionSet } | null = null;
  private pendingLogicalRetiredRelease: { readonly identity: string; readonly set: AdmissionSet } | null = null;
  private pendingInPlaceAdmission: { readonly fingerprint: string; readonly promise: Promise<PreparedInPlaceIngressAdmission> } | null = null;
  private uncertainAdmission: {
    readonly target: AdmissionSet;
    readonly identity: string;
    readonly previousActive: AdmissionSet | null;
    readonly dataAdmission?: CandidateDataAdmission;
    readonly mode: AdmissionTransitionMode;
    pendingResolution: 'committed' | 'not_committed' | null;
    resolutionPromise: Promise<void> | null;
  } | null = null;
  private pendingPrepareRecovery: {
    readonly target: AdmissionSet;
    readonly identity: string;
    outcome: 'active' | 'prepared' | 'absent' | null;
    recovering: boolean;
  } | null = null;
  private resolvingUncertain = false;
  private recoveryEvent: MasterIngressRecoveryEvent | null = null;
  private pendingNewBootEvent: Extract<MasterIngressRecoveryEvent, { readonly kind: 'new_boot' }> | null = null;
  private pendingSameBoot: IngressBootRecoveryToken | null = null;
  private retryRecoveryEvent: MasterIngressRecoveryEvent | null = null;
  private recoveryTokenActive = false;
  private bootGeneration = 0;
  private connectionGeneration = 0;
  private lifecycleGeneration = 0;
  private sessionPublicationAllowed = true;

  constructor(private readonly options: MasterIngressControllerOptions) {
    requirePositive(options.controlPort, 'controlPort');
    requirePositive(options.publicPort, 'publicPort');
    this.spawn = options.spawn ?? spawnChild;
    this.startupTimeoutMs = options.startupTimeoutMs ?? 30_000;
    this.leaseDurationMs = options.leaseDurationMs ?? 15_000;
    this.now = options.now ?? Date.now;
    this.monotonicNow = options.monotonicNow ?? (() => performance.now());
    requirePositive(this.startupTimeoutMs, 'startupTimeoutMs');
    requirePositive(this.leaseDurationMs, 'leaseDurationMs');
    this.authority = { controller_epoch: options.controllerEpoch, controller_id: options.controllerId };
    this.childCredential = deriveSupervisionProcessKey(options.rootKey, options.instanceId, 'ingress', randomUUID(), randomUUID());
    this.fetch = options.fetch ?? fetch;
    this.identityControl = options.processIdentity ?? DEFAULT_INGRESS_PROCESS_IDENTITY;
    this.probeSleep = options.probeSleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.probeIntervalMs = Math.max(25, Math.floor(this.startupTimeoutMs / 60));
  }

  get currentState(): MasterIngressControllerState { return this.state; }
  get origin(): MasterIngressControllerOrigin | null { return this.ingressOrigin; }
  get controlPort(): number { return this.options.controlPort; }
  get publicPort(): number { return this.options.publicPort; }

  attachedIngressIdentity(): ProcessIdentity | null {
    return this.authenticatedIngressIdentity === null ? null : Object.freeze({ ...this.authenticatedIngressIdentity });
  }

  authenticatedRateLimitSession(token?: IngressBootRecoveryToken): SupervisedWorkerRateLimitSession | null {
    const identity = this.authenticatedIngressIdentity;
    if (!this.sessionPublicationAllowed || this.client === null || identity === null
      || (this.recoveryTokenActive && token !== this.bootGeneration)
      || (token !== undefined && token !== this.bootGeneration)) return null;
    return {
      supervisionPort: this.options.controlPort,
      expectedIngress: {
        process_instance_id: identity.process_instance_id,
        boot_nonce: identity.boot_nonce,
      },
    };
  }

  subscribeState(listener: (state: MasterIngressControllerState) => void): () => void {
    this.stateListeners.add(listener);
    return () => { this.stateListeners.delete(listener); };
  }

  subscribeEligibilityChange(listener: () => void): () => void {
    this.eligibilityListeners.add(listener);
    return () => { this.eligibilityListeners.delete(listener); };
  }

  mutationReadiness(evidence?: MasterIngressMutationReadinessEvidence): MasterIngressMutationReadiness {
    const status = this.trustedStatus;
    const freshnessMargin = Math.max(1, Math.floor(this.leaseDurationMs / 3));
    if (this.client === null || this.state !== 'attached' || status === null || status.state !== 'attached'
      || this.trustedStatusAt < 0) return { ready: false, reason: 'not_attached' };
    if (this.trustedStatusAuthority?.controller_id !== this.authority.controller_id
      || this.trustedStatusAuthority?.controller_epoch !== this.authority.controller_epoch) {
      return { ready: false, reason: 'authority_mismatch' };
    }
    if (this.monotonicNow() >= this.leaseDeadline - freshnessMargin) return { ready: false, reason: 'lease_margin' };
    const active = status.registry.active;
    if (active === null) return { ready: false, reason: 'active_missing' };
    if (status.registry.prepared !== null) return { ready: false, reason: 'prepared_pending' };
    if (status.registry.retired.length > 0 || (status.registry.logical_retired?.length ?? 0) > 0) return { ready: false, reason: 'retired_pending' };
    if (this.pendingRetiredRelease !== null || this.pendingLogicalRetiredRelease !== null) return { ready: false, reason: 'retired_release_pending' };
    if (evidence === undefined) return { ready: true };
    if (evidence.hasActiveOperation) return { ready: false, reason: 'active_operation' };
    if (active.revision !== evidence.revision) return { ready: false, reason: 'active_revision_mismatch' };
    if (active.content_hash !== evidence.content_hash) return { ready: false, reason: 'active_content_mismatch' };
    if (active.plugin_catalog_hash !== evidence.plugin_catalog_hash) return { ready: false, reason: 'plugin_catalog_mismatch' };
    return { ready: true };
  }

  isMutationReady(evidence?: MasterIngressMutationReadinessEvidence): boolean {
    return this.mutationReadiness(evidence).ready;
  }

  /** Recovery control may run with no active workers, but never with an untrusted control plane. */
  isRecoveryReady(): boolean {
    const status = this.trustedStatus;
    const freshnessMargin = Math.max(1, Math.floor(this.leaseDurationMs / 3));
    return this.client !== null && this.state === 'attached' && status !== null && status.state === 'attached'
      && this.trustedStatusAuthority?.controller_id === this.authority.controller_id
      && this.trustedStatusAuthority?.controller_epoch === this.authority.controller_epoch
      && this.trustedStatusAt >= 0 && this.monotonicNow() < this.leaseDeadline - freshnessMargin
      && status.registry.prepared === null && status.registry.retired.length === 0
      && (status.registry.logical_retired?.length ?? 0) === 0
      && this.pendingAdmission === null && this.uncertainAdmission === null
      && this.pendingRetiredRelease === null && this.pendingLogicalRetiredRelease === null
      && this.pendingInPlaceAdmission === null;
  }

  hasTrustedActiveAdmission(): boolean {
    return this.trustedStatus !== null && this.trustedStatus.registry.active !== null;
  }

  trustedActiveAdmission(): AdmissionSet | null {
    return this.trustedStatus?.registry.active ?? null;
  }

  verifyObservation(scope: ObservationScope, proof: ObservationProof): boolean {
    // A replacement master can attach to an ingress it did not spawn.
    const identity = this.authenticatedIngressIdentity;
    return identity !== null && verifyObservation(this.credential(identity).process_key, scope, proof);
  }

  verifyInternalAnonymousAdmission(worker: import('../rate-limit').RateLimitWorkerIdentity, target: import('../plugin-extensions').AdmissionTarget, proof: InternalAnonymousProof): boolean {
    const identity = this.authenticatedIngressIdentity;
    return identity !== null && verifyInternalAnonymousAdmission(this.credential(identity).process_key, worker, target, proof);
  }

  trustedActiveAdmissionIfFresh(): AdmissionSet | null {
    const status = this.trustedStatus;
    if (this.client === null || this.state !== 'attached' || status?.state !== 'attached'
      || this.trustedStatusAuthority?.controller_id !== this.authority.controller_id
      || this.trustedStatusAuthority?.controller_epoch !== this.authority.controller_epoch
      || this.trustedStatusAt < 0 || this.monotonicNow() >= this.leaseDeadline) return null;
    return status.registry.active;
  }

  trustedAdmissionRegistryIfFresh(): import('./admission-registry').AdmissionRegistryStatus | null {
    const status = this.trustedStatus;
    if (this.client === null || this.state !== 'attached' || status?.state !== 'attached'
      || this.trustedStatusAuthority?.controller_id !== this.authority.controller_id
      || this.trustedStatusAuthority?.controller_epoch !== this.authority.controller_epoch
      || this.trustedStatusAt < 0 || this.monotonicNow() >= this.leaseDeadline) return null;
    return status.registry;
  }

  currentControllerAuthority(): ControllerAuthority { return { ...this.authority }; }

  async cleanupAfterStartupFailure(): Promise<MasterIngressStartupFailureDisposition> {
    let statusRefreshed = false;
    if (this.client !== null) {
      try { await this.status(); } catch { /* disconnect below preserves an ambiguous data plane */ }
      statusRefreshed = this.trustedStatus !== null;
    }
    const registry = this.trustedStatus?.registry ?? null;
    const hasPendingAdmission = this.pendingAdmission !== null || this.pendingInPlaceAdmission !== null;
    const hasPendingRetiredRelease = this.pendingRetiredRelease !== null || this.pendingLogicalRetiredRelease !== null;
    const hasLogicalRetired = (registry?.logical_retired?.length ?? 0) > 0;
    const safeEmpty = this.ingressOrigin === 'spawned'
      && statusRefreshed
      && registry !== null
      && registry.active === null
      && registry.prepared === null
      && !hasLogicalRetired
      && !hasPendingAdmission
      && !hasPendingRetiredRelease
      && this.uncertainAdmission === null;
    const disposition = this.ingressOrigin === 'adopted'
      ? this.startupFailureDisposition('preserved', statusRefreshed, 'adopted')
      : safeEmpty ? Object.freeze({
        kind: 'shutdown_safe_empty' as const,
        origin: 'spawned' as const,
        evidence: Object.freeze({
          registry: immutableRegistry(registry)!,
          statusRefreshed: true as const,
          pendingAdmission: false as const,
          uncertainAdmission: false as const,
          pendingRetiredRelease: false as const,
        }),
      })
      : this.startupFailureDisposition('preserved', statusRefreshed,
        this.ingressOrigin === null ? 'unowned' as const
          : !statusRefreshed ? 'status_unavailable' as const
            : this.uncertainAdmission !== null || hasPendingAdmission || hasPendingRetiredRelease ? 'uncertain' as const
              : registry?.active !== null || hasLogicalRetired ? 'active' as const : 'prepared' as const);
    if (disposition.kind === 'shutdown_safe_empty') {
      await this.shutdownDataPlane();
    } else {
      await this.disconnect();
    }
    return disposition;
  }

  private startupFailureDisposition(
    kind: 'preserved',
    statusRefreshed: boolean,
    reason: 'adopted' | 'active' | 'prepared' | 'uncertain' | 'status_unavailable' | 'unowned',
  ): MasterIngressStartupFailureDisposition {
    return Object.freeze({
      kind,
      origin: this.ingressOrigin,
      evidence: Object.freeze({
        registry: immutableRegistry(this.trustedStatus?.registry ?? null),
        statusRefreshed,
        pendingAdmission: this.pendingAdmission !== null || this.pendingInPlaceAdmission !== null,
        uncertainAdmission: this.uncertainAdmission !== null,
        pendingRetiredRelease: this.pendingRetiredRelease !== null || this.pendingLogicalRetiredRelease !== null,
        reason,
      }),
    });
  }

  async connect(): Promise<void> {
    this.disconnected = false;
    this.lifecycleGeneration += 1;
    this.sessionPublicationAllowed = false;
    try {
      await this.attachToExisting();
    } catch (error) {
      if (!(error instanceof MasterIngressControllerError)
        || error.code !== 'unavailable') throw error;
      await this.spawnAndAttach();
    }
    if (this.disconnected) return;
    if (this.client === null) throw new MasterIngressControllerError('not_attached', 'ingress controller did not attach');
    try {
      const leaseDeadline = this.monotonicNow() + this.leaseDurationMs;
      await this.enqueue((signal) => this.client!.lease(
        this.authority,
        this.now() + this.leaseDurationMs,
        this.nextSequence(signal),
        undefined,
        signal,
      ));
      this.leaseDeadline = leaseDeadline;
    } catch (error) {
      this.clearFreshness();
      this.markControlRecovering(error);
      throw error;
    }
    const status = await this.enqueue((signal) => this.statusNow(undefined, signal));
    if (this.disconnected) return;
    this.admissionSequence = Math.max(
      this.admissionSequence,
      status.registry.active?.admission_sequence ?? 0,
      status.registry.prepared?.admission_sequence ?? 0,
      ...(status.registry.logical_retired ?? []).map((entry) => entry.admission.admission_sequence),
    );
    if (status.registry.retired.length > 0 && this.pendingRetiredRelease === null) {
      this.markControlRecovering(new Error('retired ingress admission has no local exit proof'));
      return;
    }
    this.startLeaseRenewal();
  }

  prepare(workers: readonly ServingConfigWorker[], signal?: AbortSignal, handoffTimeoutMs?: number, websocketMaxConnections: number | null = DEFAULT_WEBSOCKET_MAX_CONNECTIONS,
    websocketMaxMessageBytes = DEFAULT_WEBSOCKET_MAX_MESSAGE_BYTES, requestLogCollectorEntry?: string,
    preparedPolicy?: CandidateDataAdmission): Promise<PreparedIngressAdmission> {
    this.requireMutation();
    throwIfAborted(signal);
    const handoffBudgetMs = handoffTimeoutMs ?? DEFAULT_PUBLICATION_POLICY.drain_timeout_ms;
    if (!Number.isSafeInteger(handoffBudgetMs) || handoffBudgetMs <= 0 || handoffBudgetMs > 2_147_483_000) {
      throw new MasterIngressControllerError('invalid_options', 'handoff timeout is invalid');
    }
    const scope = this.captureAdmissionHandleScope();
    const set = this.toAdmissionSet(workers, websocketMaxConnections, websocketMaxMessageBytes, requestLogCollectorEntry);
    const body = { admission: set, handoff_timeout_ms: handoffBudgetMs,
      ...(preparedPolicy === undefined ? {} : { dataAdmission: preparedPolicy }) };
    const fingerprint = canonicalJson({ ...body, admission: { ...set, admission_sequence: 0 } });
    if (this.pendingAdmission?.fingerprint === fingerprint) return this.pendingAdmission.promise;
    this.beginPrepareRecovery(set);
    let pending: NonNullable<typeof this.pendingAdmission>;
    const promise = (async (): Promise<PreparedIngressAdmission> => {
      let previousActive: AdmissionSet | null = null;
      const previousAdmission = (registry: IngressStatusPayload['registry']): AdmissionSet | null => {
        if (registry.active === null || admissionSetIdentity(registry.active) !== admissionSetIdentity(set)) return registry.active;
        const retired = registry.retired.find((candidate) => admissionSetRetiredId(candidate) === registry.handoff?.retired_id);
        if (retired !== undefined) return retired;
        if (registry.retired.length > 0) this.admissionOutcomeUnknown('retired handoff identity is unavailable after prepare recovery', registry);
        return null;
      };
      const task = this.enqueueTask(async (queueSignal) => {
        try {
          this.assertAdmissionHandleScope(scope);
          await this.command('/prepare', body, scope, queueSignal);
          throwIfAborted(queueSignal);
          previousActive = previousAdmission((await this.statusNow(scope, queueSignal)).registry);
          throwIfAborted(queueSignal);
          this.assertAdmissionHandleScope(scope);
        }
        catch (cause) {
          throwIfAborted(queueSignal);
          this.assertAdmissionHandleScope(scope);
          const observed = await this.statusAfterFailure(cause, scope, queueSignal);
          throwIfAborted(queueSignal);
          this.assertAdmissionHandleScope(scope);
          previousActive = previousAdmission(observed.registry);
          const identity = admissionSetIdentity(set);
          const prepared = observed.registry.prepared !== null && admissionSetIdentity(observed.registry.prepared) === identity;
          const active = observed.registry.active !== null && admissionSetIdentity(observed.registry.active) === identity;
          if (!prepared && !active) this.admissionOutcomeUnknown('ingress prepare outcome is unknown', cause);
        }
      }, signal, this.startupTimeoutMs);
      try {
        await task.result;
      } catch (cause) {
        if (!(cause instanceof MasterIngressControllerError) || cause.code !== 'control_recovering'
          || this.pendingPrepareRecovery?.identity !== admissionSetIdentity(set)) throw cause;
        const control = await this.recoverControl();
        if (control.recovered) {
          if (control.event === 'new_boot') void this.invokeRecovered().catch(() => undefined);
          else await this.invokeRecovered();
        }
        this.assertAdmissionHandleScope(scope);
        const recovery = this.pendingPrepareRecovery;
        if (recovery === null || recovery.outcome === null || recovery.outcome === 'absent') {
          throw new MasterIngressControllerError('admission_not_committed', 'ingress prepare was not applied; abort is safe');
        }
        const registry = this.trustedStatus?.registry;
        if (registry === undefined) this.admissionOutcomeUnknown('signed prepare recovery registry is unavailable', cause);
        previousActive = previousAdmission(registry);
      }
      let commitPromise: Promise<void> | null = null;
      return {
        commit: async (dataAdmission?: CandidateDataAdmission) => {
          const run = async (): Promise<void> => {
            try {
              throwIfAborted(signal);
              this.assertAdmissionHandleScope(scope);
              this.beginUncertainAdmission(set, dataAdmission);
              const task = this.enqueueTask((queueSignal) => this.commitAdmission(set, scope, queueSignal), signal, this.startupTimeoutMs);
              let outcome: 'committed' | 'not_committed';
              let resolvedByRecovery = false;
              try {
                outcome = await task.result;
              } catch (cause) {
                const uncertain = this.uncertainAdmission;
                if (!(cause instanceof MasterIngressControllerError) || cause.code !== 'control_recovering'
                  || uncertain?.identity !== admissionSetIdentity(set)) throw cause;
                const recovery = await this.recoverControl();
                if (recovery.recovered) {
                  if (recovery.event === 'new_boot') void this.invokeRecovered().catch(() => undefined);
                  else await this.invokeRecovered();
                }
                this.assertAdmissionHandleScope(scope);
                const active = this.trustedStatus?.registry.active;
                if (uncertain.pendingResolution === 'not_committed') {
                  throw new MasterIngressControllerError('admission_not_committed', 'ingress commit was not applied; abort is safe');
                }
                if (!active || admissionSetIdentity(active) !== uncertain.identity) {
                  throw new MasterIngressControllerError('outcome_unknown', 'ingress recovery has not confirmed the commit', { cause });
                }
                outcome = 'committed';
                resolvedByRecovery = true;
              }
              throwIfAborted(signal);
              this.assertAdmissionHandleScope(scope);
              if (!resolvedByRecovery) await this.resolveAdmission(set, outcome, scope, signal);
              this.assertAdmissionHandleScope(scope);
              if (outcome === 'not_committed') {
                throw new MasterIngressControllerError('admission_not_committed', 'ingress commit was not applied; abort is safe');
              }
            } finally { if (this.pendingAdmission === pending) this.pendingAdmission = null; }
          };
          if (commitPromise === null) {
            commitPromise = run().catch((error) => {
              commitPromise = null;
              throw error;
            });
          }
          return commitPromise;
        },
        abort: async () => {
          try { this.assertAdmissionHandleScope(scope); await this.abortAdmission(set, scope); }
          finally { if (this.pendingAdmission === pending) this.pendingAdmission = null; }
        },
        handoffStatus: async () => {
          if (previousActive === null) return null;
          this.assertAdmissionHandleScope(scope);
          throwIfAborted(signal);
          const status = await this.enqueue((queueSignal) => this.statusNow(scope, queueSignal), signal);
          this.assertAdmissionHandleScope(scope);
          const handoff = status.registry.handoff;
          if (handoff === null || handoff === undefined
            || handoff.retired_id !== admissionSetRetiredId(previousActive)) {
            this.admissionOutcomeUnknown('signed ingress status does not match the retired handoff identity', status);
          }
          return handoff;
        },
        releaseRetiredAfterExitProof: async () => {
          try {
            this.assertAdmissionHandleScope(scope);
            await this.enqueue((queueSignal) => this.releaseRetiredAfterExitProof(previousActive, scope, queueSignal), signal);
          } finally {
            if (this.pendingAdmission === pending) this.pendingAdmission = null;
          }
        },
      };
    })();
    pending = { fingerprint, promise };
    this.pendingAdmission = pending;
    void promise.catch(() => { if (this.pendingAdmission === pending) this.pendingAdmission = null; });
    void promise.then(() => {
      if (this.pendingPrepareRecovery?.identity === admissionSetIdentity(set)) this.pendingPrepareRecovery = null;
    }, () => {
      if (this.pendingPrepareRecovery?.identity === admissionSetIdentity(set)) this.pendingPrepareRecovery = null;
    });
    return promise;
  }

  /**
   * In-place cutover swaps only the configuration version on the same physical worker batch.
   * The candidate must match the active admission in process identity, catalog and limits;
   * in-flight streams of the previous version keep their serving target and are not cancelled.
   */
  prepareInPlace(options: PrepareInPlaceAdmissionOptions): Promise<PreparedInPlaceIngressAdmission> {
    this.requireMutation();
    throwIfAborted(options.signal);
    const handoffBudgetMs = options.handoffTimeoutMs ?? DEFAULT_PUBLICATION_POLICY.drain_timeout_ms;
    if (!Number.isSafeInteger(handoffBudgetMs) || handoffBudgetMs <= 0 || handoffBudgetMs > 2_147_483_000) {
      throw new MasterIngressControllerError('invalid_options', 'handoff timeout is invalid');
    }
    const currentActive = this.trustedStatus?.registry.active ?? null;
    const ingressIdentity = this.attachedIngressIdentity();
    if (currentActive === null || ingressIdentity === null) {
      throw new MasterIngressControllerError('not_attached', 'in-place cutover requires an active admission and an authenticated ingress');
    }
    let candidateSequence: number;
    if (options.admissionSequence !== undefined) {
      if (!Number.isSafeInteger(options.admissionSequence) || options.admissionSequence <= currentActive.admission_sequence
        || options.admissionSequence <= this.admissionSequence) {
        throw new MasterIngressControllerError('invalid_options', 'in-place admission sequence must advance');
      }
      candidateSequence = options.admissionSequence;
    } else {
      candidateSequence = Math.max(this.admissionSequence, currentActive.admission_sequence) + 1;
    }
    const set = this.buildAdmissionSet(options.workers,
      options.websocketMaxConnections === undefined ? DEFAULT_WEBSOCKET_MAX_CONNECTIONS : options.websocketMaxConnections,
      options.websocketMaxMessageBytes ?? DEFAULT_WEBSOCKET_MAX_MESSAGE_BYTES,
      options.requestLogCollectorEntry, candidateSequence);
    if (!inPlaceAdmissionCompatible(currentActive, set)) {
      throw new MasterIngressControllerError('invalid_options', 'candidate admission is not compatible with active admission for in-place cutover');
    }
    const body = { admission: set, handoff_timeout_ms: handoffBudgetMs, mode: 'in_place' as const,
      ...(options.preparedPolicy === undefined ? {} : { dataAdmission: options.preparedPolicy }) };
    const fingerprint = canonicalJson({ ...body, admission: { ...set, admission_sequence: 0 } });
    if (this.pendingInPlaceAdmission?.fingerprint === fingerprint) return this.pendingInPlaceAdmission.promise;
    this.admissionSequence = Math.max(this.admissionSequence, set.admission_sequence);
    const scope = this.captureAdmissionHandleScope();
    this.beginPrepareRecovery(set);
    let pending: NonNullable<typeof this.pendingInPlaceAdmission>;
    const promise = (async (): Promise<PreparedInPlaceIngressAdmission> => {
      const task = this.enqueueTask(async (queueSignal) => {
        try {
          this.assertAdmissionHandleScope(scope);
          await this.command('/prepare', body, scope, queueSignal);
          throwIfAborted(queueSignal);
          await this.statusNow(scope, queueSignal);
          throwIfAborted(queueSignal);
          this.assertAdmissionHandleScope(scope);
        }
        catch (cause) {
          throwIfAborted(queueSignal);
          this.assertAdmissionHandleScope(scope);
          const observed = await this.statusAfterFailure(cause, scope, queueSignal);
          throwIfAborted(queueSignal);
          this.assertAdmissionHandleScope(scope);
          const identity = admissionSetIdentity(set);
          const prepared = observed.registry.prepared !== null && admissionSetIdentity(observed.registry.prepared) === identity;
          const active = observed.registry.active !== null && admissionSetIdentity(observed.registry.active) === identity;
          if (!prepared && !active) this.admissionOutcomeUnknown('ingress in-place prepare outcome is unknown', cause);
        }
      }, options.signal, this.startupTimeoutMs);
      try {
        await task.result;
      }
      catch (cause) {
        if (!(cause instanceof MasterIngressControllerError) || cause.code !== 'control_recovering'
          || this.pendingPrepareRecovery?.identity !== admissionSetIdentity(set)) throw cause;
        const control = await this.recoverControl();
        if (control.recovered) {
          if (control.event === 'new_boot') void this.invokeRecovered().catch(() => undefined);
          else await this.invokeRecovered();
        }
        this.assertAdmissionHandleScope(scope);
        const recovery = this.pendingPrepareRecovery;
        if (recovery === null || recovery.outcome === null || recovery.outcome === 'absent') {
          throw new MasterIngressControllerError('admission_not_committed', 'ingress in-place prepare was not applied; abort is safe');
        }
      }
      let commitPromise: Promise<void> | null = null;
      return {
        admission: set,
        previousActive: currentActive,
        ingressIdentity,
        commit: (dataAdmission?: CandidateDataAdmission) => {
          const run = async (): Promise<void> => {
            try {
              throwIfAborted(options.signal);
              this.assertAdmissionHandleScope(scope);
              this.beginUncertainAdmission(set, dataAdmission, 'in_place');
              const commitTask = this.enqueueTask((queueSignal) => this.commitAdmission(set, scope, queueSignal), options.signal, this.startupTimeoutMs);
              let outcome: 'committed' | 'not_committed';
              let resolvedByRecovery = false;
              try {
                outcome = await commitTask.result;
              }
              catch (cause) {
                const uncertain = this.uncertainAdmission;
                if (!(cause instanceof MasterIngressControllerError) || cause.code !== 'control_recovering'
                  || uncertain?.identity !== admissionSetIdentity(set)) throw cause;
                const recovery = await this.recoverControl();
                if (recovery.recovered) {
                  if (recovery.event === 'new_boot') void this.invokeRecovered().catch(() => undefined);
                  else await this.invokeRecovered();
                }
                this.assertAdmissionHandleScope(scope);
                const active = this.trustedStatus?.registry.active;
                if (uncertain.pendingResolution === 'not_committed') {
                  throw new MasterIngressControllerError('admission_not_committed', 'ingress in-place commit was not applied; abort is safe');
                }
                if (!active || admissionSetIdentity(active) !== uncertain.identity) {
                  throw new MasterIngressControllerError('outcome_unknown', 'ingress recovery has not confirmed the in-place commit', { cause });
                }
                outcome = 'committed';
                resolvedByRecovery = true;
              }
              throwIfAborted(options.signal);
              this.assertAdmissionHandleScope(scope);
              if (!resolvedByRecovery) await this.resolveAdmission(set, outcome, scope, options.signal);
              this.assertAdmissionHandleScope(scope);
              if (outcome === 'not_committed') {
                throw new MasterIngressControllerError('admission_not_committed', 'ingress in-place commit was not applied; abort is safe');
              }
            } finally { if (this.pendingInPlaceAdmission === pending) this.pendingInPlaceAdmission = null; }
          };
          if (commitPromise === null) {
            commitPromise = run().catch((error) => {
              commitPromise = null;
              throw error;
            });
          }
          return commitPromise;
        },
        abort: async () => {
          try { this.assertAdmissionHandleScope(scope); await this.abortAdmission(set, scope); }
          finally { if (this.pendingInPlaceAdmission === pending) this.pendingInPlaceAdmission = null; }
        },
        handoffStatus: async () => {
          this.assertAdmissionHandleScope(scope);
          throwIfAborted(options.signal);
          const status = await this.enqueue((queueSignal) => this.statusNow(scope, queueSignal), options.signal);
          this.assertAdmissionHandleScope(scope);
          return this.inPlaceHandoffStatus(status, currentActive);
        },
        releaseLogicalRetired: async () => {
          try {
            this.assertAdmissionHandleScope(scope);
            await this.enqueue((queueSignal) => this.releaseLogicalRetiredAdmission(currentActive, scope, queueSignal), options.signal);
          } finally {
            if (this.pendingInPlaceAdmission === pending) this.pendingInPlaceAdmission = null;
          }
        },
      };
    })();
    pending = { fingerprint, promise };
    this.pendingInPlaceAdmission = pending;
    void promise.catch(() => { if (this.pendingInPlaceAdmission === pending) this.pendingInPlaceAdmission = null; });
    void promise.then(() => {
      if (this.pendingPrepareRecovery?.identity === admissionSetIdentity(set)) this.pendingPrepareRecovery = null;
    }, () => {
      if (this.pendingPrepareRecovery?.identity === admissionSetIdentity(set)) this.pendingPrepareRecovery = null;
    });
    return promise;
  }

  private inPlaceHandoffStatus(status: IngressStatusPayload, currentActive: AdmissionSet): IngressHandoffStatus | null {
    const expectedRetiredId = admissionSetRetiredId(currentActive);
    const logical = (status.registry.logical_retired ?? []).find((entry) => entry.retired_id === expectedRetiredId);
    const handoff = status.registry.handoff ?? null;
    if (logical === undefined) {
      if (handoff !== null && handoff.retired_id === expectedRetiredId) {
        this.admissionOutcomeUnknown('signed ingress status lost the logically retired admission while its handoff is still reported', status);
      }
      return null;
    }
    if (handoff === null || handoff.retired_id !== expectedRetiredId
      || handoff.pending !== logical.pending || handoff.complete !== logical.complete) {
      this.admissionOutcomeUnknown('signed ingress status does not match the logically retired handoff identity', status);
    }
    return handoff;
  }

  /** A recovered in-place commit has no new prepare/commit side effect. Only observation and release remain. */
  async recoverInPlaceAdmission(expected: AdmissionSet, retiredLogical: AdmissionSet): Promise<PreparedInPlaceIngressAdmission> {
    const scope = this.captureAdmissionHandleScope();
    const ingressIdentity = this.attachedIngressIdentity();
    if (ingressIdentity === null) throw new MasterIngressControllerError('not_attached', 'ingress identity is unavailable');
    const expectedIdentity = admissionSetIdentity(expected);
    const retiredIdentity = admissionSetIdentity(retiredLogical);
    const check = async (allowReleased: boolean): Promise<IngressStatusPayload> => {
      const status = await this.status(scope);
      const logical = status.registry.logical_retired ?? [];
      if (status.registry.active === null || admissionSetIdentity(status.registry.active) !== expectedIdentity
        || status.registry.prepared !== null || status.registry.retired.length !== 0
        || (allowReleased ? logical.length !== 0
          : logical.length !== 1 || admissionSetIdentity(logical[0]!.admission) !== retiredIdentity)) {
        throw new MasterIngressControllerError('control_recovering', 'recovered in-place admission membership changed');
      }
      return status;
    };
    await check(false);
    return {
      admission: expected,
      previousActive: retiredLogical,
      ingressIdentity,
      commit: async () => { throw new MasterIngressControllerError('invalid_options', 'recovered admission is already committed'); },
      abort: async () => { throw new MasterIngressControllerError('invalid_options', 'recovered admission cannot be aborted'); },
      handoffStatus: async () => {
        const status = await check(false);
        const expectedRetiredId = admissionSetRetiredId(retiredLogical);
        return status.registry.handoff?.retired_id === expectedRetiredId ? status.registry.handoff : null;
      },
      releaseLogicalRetired: async () => {
        await check(false);
        await this.enqueue((signal) => this.releaseLogicalRetiredAdmission(retiredLogical, scope, signal));
        await check(true);
      },
    };
  }

  async status(scope?: AdmissionHandleScope): Promise<IngressStatusPayload> {
    return this.enqueue((signal) => this.statusNow(scope, signal));
  }

  /** A recovered commit has no new prepare/commit side effect. Every release stays boot-fenced. */
  async recoverActiveAdmission(expected: AdmissionSet, retiredInstances: readonly string[]): Promise<PreparedWorkerAdmission> {
    const scope = this.captureAdmissionHandleScope();
    const identity = admissionSetIdentity(expected);
    const check = async () => {
      const status = await this.status(scope);
      if (status.registry.active === null || admissionSetIdentity(status.registry.active) !== identity
        || status.registry.prepared !== null || status.registry.retired.some(set =>
          set.workers.some(worker => !retiredInstances.includes(worker.worker_instance_id)))) {
        throw new MasterIngressControllerError('control_recovering', 'recovered admission membership changed');
      }
      return status;
    };
    await check();
    return {
      async commit() { throw new MasterIngressControllerError('invalid_options', 'recovered admission is already committed'); },
      async abort() { throw new MasterIngressControllerError('invalid_options', 'recovered admission cannot be aborted'); },
      handoffStatus: async () => {
        const status = await check();
        return status.registry.handoff ?? null;
      },
      releaseRetiredAfterExitProof: async () => {
        const status = await check();
        for (const set of status.registry.retired) {
          await this.enqueue(signal => this.releaseRetiredAfterExitProof(set, scope, signal));
        }
        await check();
      },
    };
  }

  /**
   * Drops a candidate that never became the committed admission. The candidate must be
   * absent from prepared, active and every retired membership before this resolves.
   */
  async abortPreparedAdmission(set: AdmissionSet): Promise<void> {
    const scope = this.captureAdmissionHandleScope();
    this.assertAdmissionHandleScope(scope);
    await this.abortAdmission(set, scope);
  }

  /** Releases the logically retired admission once its last in-flight stream is gone. */
  async releaseLogicalRetired(set: AdmissionSet): Promise<void> {
    const scope = this.captureAdmissionHandleScope();
    await this.enqueue((signal) => this.releaseLogicalRetiredAdmission(set, scope, signal));
  }

  private async statusNow(scope?: AdmissionHandleScope, signal?: AbortSignal): Promise<IngressStatusPayload> {
    if (scope !== undefined) this.assertAdmissionHandleScope(scope);
    throwIfAborted(signal);
    if (this.client === null) throw new MasterIngressControllerError('not_attached', 'ingress controller is not connected');
    const client = this.client;
    try {
      const status = await client.status(this.authority, this.nextSequence(signal), signal);
      throwIfAborted(signal);
      if (scope !== undefined) this.assertAdmissionHandleScope(scope);
      this.trustStatus(status);
      return status;
    } catch (error) {
      this.clearFreshness();
      throw error;
    }
  }

  /** Establishes a sequence fence, then returns fresh signed registry evidence. */
  async fenceAndStatus(token?: IngressBootRecoveryToken): Promise<IngressStatusPayload['registry']> {
    if (token !== undefined) this.assertCurrentRecoveryToken(token);
    if (this.client === null) throw new MasterIngressControllerError('not_attached', 'ingress controller is not connected');
    const scope = this.captureAdmissionHandleScope();
    try {
      return await this.enqueue(async (signal) => {
        this.assertAdmissionHandleScope(scope);
        if (token !== undefined) this.assertCurrentRecoveryToken(token);
        const status = await this.client!.fence(this.authority, this.nextSequence(signal), undefined, signal);
        throwIfAborted(signal);
        this.assertAdmissionHandleScope(scope);
        if (token !== undefined) this.assertCurrentRecoveryToken(token);
        this.trustStatus(status);
        return status.registry;
      });
    } catch (error) {
      this.markControlRecovering(error);
      throw error;
    }
  }

  async recover(): Promise<void> {
    const recovery = await this.recoverControl();
    if (recovery.recovered) await this.invokeRecovered();
  }

  private async recoverControl(): Promise<RecoveryControlResult> {
    if (this.client === null) throw new MasterIngressControllerError('not_attached', 'ingress controller is not connected');
    this.cancelTimer();
    const boot = this.bootGeneration;
    const task = this.enqueueTask((signal) => this.recoverNow(signal));
    const recovered = await task.result;
    throwIfAborted(task.signal);
    await this.resolvePendingAdmission(task.signal);
    if (!recovered) return { recovered: false, event: null };
    return { recovered: true, event: this.bootGeneration === boot ? 'same_boot' : 'new_boot' };
  }

  async disconnect(): Promise<void> {
    this.stopRecovery();
    this.client = null;
    this.child = null;
    this.setState('stopped');
  }

  /** Synchronously prevents queued recovery, spawning, and session publication. */
  stopRecovery(): void {
    this.lifecycleGeneration += 1;
    this.sessionPublicationAllowed = false;
    this.recoveryEvent = null;
    this.pendingNewBootEvent = null;
    this.pendingSameBoot = null;
    this.retryRecoveryEvent = null;
    this.recoveryTokenActive = false;
    this.pendingPrepareRecovery = null;
    this.rotateQueueGeneration(new MasterIngressControllerError('not_attached', 'ingress recovery was stopped'));
    this.disconnected = true;
    this.cancelTimer();
    this.clearFreshness();
  }

  async shutdownDataPlane(): Promise<void> {
    const startedAt = performance.now();
    const client = this.client;
    this.stopRecovery();
    if (client === null || this.state === 'stopped') {
      await this.disconnect();
      return;
    }
    // Authenticated /shutdown only. A failed or lost command carries no exit evidence by
    // itself; the bounded exact-identity probe below decides whether the data plane is gone.
    let commandError: unknown;
    let commandOutcome: 'accepted' | 'failed' = 'accepted';
    try { await client.command(this.authority, this.nextSequence(), '/shutdown', null); }
    catch (error) { commandError = error; commandOutcome = 'failed'; }
    const evidence: { lastProbe: NonNullable<ShutdownEvidence['lastProbe']>; probeAttempts: number; deadlineExceeded: boolean; error?: unknown } = {
      lastProbe: 'not_run', probeAttempts: 0, deadlineExceeded: false,
    };
    const exit = await this.probeIngressExit(evidence);
    if (exit !== 'dead' && exit !== 'mismatch') {
      // Exact/unknown until the deadline: fail closed with a fixed sanitized error while
      // the client, captured identity, and ownership state are preserved. No signal is sent.
      const failure = new MasterIngressControllerError('outcome_unknown', 'ingress shutdown exit could not be verified');
      const causes = [failure, ...(commandOutcome === 'failed' ? [commandError] : []), ...(evidence.error === undefined ? [] : [evidence.error])];
      recordShutdownFailure('ingress_exit_probe', {
        elapsedMs: shutdownElapsedMs(startedAt), timeoutMs: this.startupTimeoutMs, commandOutcome,
        capturedIdentity: this.capturedIngressIdentity !== null,
        ...(this.capturedIngressIdentity === null ? {} : { pid: this.capturedIngressIdentity.pid }),
        ...(this.ingressOrigin === null ? {} : { origin: this.ingressOrigin }),
        lastProbe: evidence.lastProbe, probeAttempts: evidence.probeAttempts, deadlineExceeded: evidence.deadlineExceeded,
      }, causes.length === 1 ? failure : new AggregateError(causes, 'ingress shutdown verification failed'));
      throw failure;
    }
    this.capturedIngressIdentity = null;
    await this.disconnect();
  }

  /**
   * Bounded OS probe of the saved exact identity: dead or mismatch proves the owned ingress
   * instance is gone (including PID replacement); exact and unknown are retried within
   * the same deadline and never count as exit proof. The child exit event is not used as a
   * separate proof channel — the probe is unified for spawned and adopted ingresses.
   */
  private async probeIngressExit(evidence: { lastProbe: NonNullable<ShutdownEvidence['lastProbe']>; probeAttempts: number; deadlineExceeded: boolean; error?: unknown }): Promise<'dead' | 'mismatch' | 'unverified'> {
    const captured = this.capturedIngressIdentity;
    if (captured === null) return 'unverified';
    const deadline = this.now() + this.startupTimeoutMs;
    const delays = [25, 50, 100, 250] as const;
    let attempt = 0;
    while (this.now() < deadline) {
      let probe: ProcessIdentityProbe;
      evidence.probeAttempts += 1;
      try { probe = await this.identityControl.probe(captured); }
      catch (error) { evidence.lastProbe = 'threw'; evidence.error = error; return 'unverified'; }
      evidence.lastProbe = probe;
      if (probe === 'dead' || probe === 'mismatch') return probe;
      // OS records can disappear in stages during exit (for example Linux exe
      // before stat). Keep the saved identity and retry unknown within this window.
      const remaining = deadline - this.now();
      if (remaining <= 0) break;
      await this.probeSleep(Math.min(delays[attempt++] ?? this.probeIntervalMs, this.probeIntervalMs, remaining));
    }
    evidence.deadlineExceeded = true;
    return 'unverified';
  }

  async stop(shutdown = true): Promise<void> {
    if (!shutdown) return this.disconnect();
    return this.shutdownDataPlane();
  }

  private async attachToExisting(): Promise<void> {
    const lifecycle = this.lifecycleGeneration;
    this.assertRecoveryEligible(lifecycle);
    const baseUrl = this.baseUrl();
    let identity;
    try { identity = await discoverIngressIdentity(baseUrl, this.fetch, DISCOVERY_TIMEOUT_MS); }
    catch (cause) {
      if (cause instanceof IngressDiscoveryError && cause.code === 'unavailable') {
        throw new MasterIngressControllerError('unavailable', 'ingress control endpoint is unavailable', { cause });
      }
      if (cause instanceof IngressDiscoveryError && cause.code === 'outcome_unknown') {
        throw new MasterIngressControllerError('outcome_unknown', 'ingress identity discovery outcome is unknown', { cause });
      }
      throw cause;
    }
    this.assertRecoveryEligible(lifecycle);
    const credential = this.credential(identity);
    const client = new IngressControllerClient({ baseUrl, credential, fetch: this.fetch });
    try { await client.identity(); }
    catch (cause) { throw this.mapDiscoveryFailure(cause); }
    this.assertRecoveryEligible(lifecycle);
    const challenge = await client.challenge(this.authority);
    this.assertRecoveryEligible(lifecycle);
    await client.attach(challenge, this.authority, this.nextSequence());
    this.assertRecoveryEligible(lifecycle);
    const attachedStatus = await client.status(this.authority, this.nextSequence());
    this.assertRecoveryEligible(lifecycle);
    const captured = await this.captureIngressIdentity(attachedStatus, identity);
    await this.requireOwnershipRelease(identity);
    this.assertRecoveryEligible(lifecycle);
    this.client = client;
    this.authenticatedIngressIdentity = identity;
    this.capturedIngressIdentity = captured;
    this.connectionGeneration += 1;
    this.sessionPublicationAllowed = true;
    this.trustStatus(attachedStatus);
    this.ingressOrigin = 'adopted';
    this.setState('attached');
  }

  private async spawnAndAttach(previous?: ProcessIdentity, signal?: AbortSignal): Promise<Extract<MasterIngressRecoveryEvent, { readonly kind: 'new_boot' }> | null> {
    const lifecycle = this.lifecycleGeneration;
    if (!this.isRecoveryEligible(lifecycle)) return null;
    this.childCredential = deriveSupervisionProcessKey(this.options.rootKey, this.options.instanceId, 'ingress', randomUUID(), randomUUID());
    const childEnvironment: NodeJS.ProcessEnv = { ...(this.options.environment ?? process.env) };
    for (const name of [
      'BUNGEE_PLUGIN_SECRETS_KEY', 'BUNGEE_ROLE', 'HOST', 'PORT', 'WORKER_ID', 'WORKER_COUNT',
      'BUNGEE_INGRESS_CREDENTIAL', 'BUNGEE_INGRESS_TRANSPORT_SECRET', 'BUNGEE_INGRESS_INSTANCE_LOCK_PATH',
      'BUNGEE_INGRESS_ACCESS_DB_PATH',
      'BUNGEE_INGRESS_PUBLIC_HOST', 'BUNGEE_INGRESS_PUBLIC_PORT', 'BUNGEE_INGRESS_SUPERVISION_PORT',
      'BUNGEE_INGRESS_STARTUP_WATCHDOG_MS',
    ]) delete childEnvironment[name];
    const identity = await this.waitForIdentityAfterSpawn(childEnvironment, signal);
    this.assertRecoveryEligible(lifecycle);
    if (identity.process_instance_id !== this.childCredential.identity.process_instance_id
      || identity.boot_nonce !== this.childCredential.identity.boot_nonce) {
      // No OS signal: an unattached spawned ingress self-terminates through its startup watchdog.
      throw new SupervisionProtocolError('identity_mismatch', 'spawned ingress identity does not match its credential');
    }
    const client = new IngressControllerClient({ baseUrl: this.baseUrl(), credential: this.childCredential, fetch: this.fetch });
    try { await client.identity(signal); }
    catch (cause) { throw this.mapDiscoveryFailure(cause); }
    this.assertRecoveryEligible(lifecycle);
    const challenge = await client.challenge(this.authority, randomUUID(), 1, signal);
    this.assertRecoveryEligible(lifecycle);
    await client.attach(challenge, this.authority, this.nextSequence(signal), randomUUID(), signal);
    this.assertRecoveryEligible(lifecycle);
    const attachedStatus = await client.status(this.authority, this.nextSequence(signal), signal);
    this.assertRecoveryEligible(lifecycle);
    const captured = await this.captureIngressIdentity(attachedStatus, identity);
    await this.requireOwnershipRelease(identity);
    if (!this.isRecoveryEligible(lifecycle)) return null;
    if (previous !== undefined) {
      return this.acceptNewBoot(previous, identity, client, attachedStatus, 'spawned', captured);
    }
    this.client = client;
    this.authenticatedIngressIdentity = identity;
    this.capturedIngressIdentity = captured;
    this.connectionGeneration += 1;
    this.sessionPublicationAllowed = true;
    this.trustStatus(attachedStatus);
    this.setState('attached');
    return null;
  }

  private async waitForIdentityAfterSpawn(environment: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<import('../supervision').ProcessIdentity> {
    const lifecycle = this.lifecycleGeneration;
    this.assertRecoveryEligible(lifecycle);
    for (const name of Object.values(DAEMON_BOOTSTRAP_ENV_NAMES)) delete environment[name];
    clearDaemonBootstrapEnvironment(environment);
    delete environment[PROCESS_LIFETIME_GUARD_ENV];
    const guard = this.options.processIdentity === undefined && process.platform !== 'win32'
      ? armProcessLifetimeGuard({directory: join(dirname(this.options.instanceLockPath), 'runtime', 'ingress'),
        processInstanceId: this.childCredential.identity.process_instance_id}) : null;
    try { this.child = this.spawn(this.options.executable, [this.options.entry,
      `${DAEMON_PROCESS_IDENTITY_MARKER_PREFIX}${this.childCredential.identity.process_instance_id}`], {
      cwd: this.options.cwd, detached: true, shell: false,
      stdio: guard === null ? ['ignore', 'inherit', 'inherit'] : ['ignore', 'inherit', 'inherit', guard.fd],
      env: {
        ...environment,
        ...(guard === null ? {} : {[PROCESS_LIFETIME_GUARD_ENV]: JSON.stringify(guard.facts)}),
        BUNGEE_ROLE: 'ingress',
        BUNGEE_INGRESS_CREDENTIAL: serializeSupervisionCredential(this.childCredential),
        BUNGEE_INGRESS_TRANSPORT_SECRET: this.options.transportSecret,
        BUNGEE_INGRESS_INSTANCE_LOCK_PATH: this.options.instanceLockPath,
        ...(this.options.accessLogDbPath === undefined ? {} : {
          BUNGEE_INGRESS_ACCESS_DB_PATH: resolve(this.options.cwd, this.options.accessLogDbPath),
        }),
        BUNGEE_INGRESS_PUBLIC_HOST: this.options.publicHost,
        BUNGEE_INGRESS_PUBLIC_PORT: String(this.options.publicPort),
        BUNGEE_INGRESS_SUPERVISION_PORT: String(this.options.controlPort),
        BUNGEE_INGRESS_STARTUP_WATCHDOG_MS: String(this.startupTimeoutMs),
      },
    }); } catch (error) { guard?.closeAfterChildExit(); throw error; }
    if (guard !== null) {
      this.child.once('exit', () => guard.closeAfterChildExit());
      this.child.once('error', () => guard.closeAfterChildExit());
    }
    this.ingressOrigin = 'spawned';
    this.child.unref();
    const deadline = this.monotonicNow() + this.startupTimeoutMs;
    while (this.monotonicNow() < deadline) {
      try {
        throwIfAborted(signal);
        const identity = await discoverIngressIdentity(this.baseUrl(), this.fetch, DISCOVERY_TIMEOUT_MS, signal);
        if (guard !== null) {
          const ack = parseProcessLifetimeHeldAck(JSON.parse(await readFile(`${this.options.instanceLockPath}.held`, 'utf8')),
            this.childCredential.process_key);
          if (ack.boot_nonce !== this.childCredential.identity.boot_nonce) throw new Error('ingress lifetime acknowledgement mismatch');
          guard.closeAfterHeldAck(ack.guard);
        }
        throwIfAborted(signal);
        this.assertRecoveryEligible(lifecycle);
        return identity;
      }
      catch (error) {
        // No OS signal on any failure: the spawned ingress owns its lifetime through the
        // startup watchdog and exits by itself when this controller never attaches.
        if (error instanceof SupervisionProtocolError) throw error;
        if (!(error instanceof IngressDiscoveryError) || error.code !== 'unavailable') throw error;
        await new Promise((resolve) => setTimeout(resolve, Math.min(25, Math.max(1, deadline - this.monotonicNow()))));
        throwIfAborted(signal);
        this.assertRecoveryEligible(lifecycle);
      }
    }
    throw new MasterIngressControllerError('outcome_unknown', 'spawned ingress did not become discoverable');
  }

  /**
   * The pid is trusted only from the authenticated signed status body; the OS capture must
   * prove that very process carries the identity marker before an attach is accepted.
   */
  private async captureIngressIdentity(attachedStatus: IngressStatusPayload, identity: import('../supervision').ProcessIdentity): Promise<CapturedProcessIdentity> {
    try {
      const captured = await this.identityControl.capture(attachedStatus.pid, identity.process_instance_id);
      if (captured.pid !== attachedStatus.pid || captured.processInstanceId !== identity.process_instance_id) {
        throw new Error('captured ingress identity disagrees with its authenticated source');
      }
      return captured;
    } catch (cause) {
      throw new MasterIngressControllerError('outcome_unknown', 'ingress process identity could not be captured', { cause });
    }
  }

  /**
   * Oracle P1 gate: an authenticated new boot may replace the captured OS identity only
   * when the previous capture proves the old ingress is gone (dead or PID replacement).
   * exact or unknown — or an old authenticated boot without any capture — rejects the
   * transfer while the recovery loop, the old client, and the old identity are kept; no
   * OS signal is sent. A same-boot re-attach refreshes its own capture and is not an
   * ownership transfer. Old ownership is judged only by authenticatedIngressIdentity —
   * ingressOrigin is set by the very spawn in flight and never proves a prior boot.
   */
  private async requireOwnershipRelease(incoming: import('../supervision').ProcessIdentity): Promise<void> {
    const previous = this.authenticatedIngressIdentity;
    if (previous !== null
      && previous.process_instance_id === incoming.process_instance_id
      && previous.boot_nonce === incoming.boot_nonce) return;
    const oldCapture = this.capturedIngressIdentity;
    if (oldCapture === null) {
      if (previous !== null) {
        throw new MasterIngressControllerError('outcome_unknown', 'ingress ownership transfer could not be verified');
      }
      return;
    }
    let probe: ProcessIdentityProbe;
    try { probe = await this.identityControl.probe(oldCapture); }
    catch { probe = 'unknown'; }
    if (probe !== 'dead' && probe !== 'mismatch') {
      throw new MasterIngressControllerError('outcome_unknown', 'ingress ownership transfer could not be verified');
    }
  }

  private credential(identity: import('../supervision').ProcessIdentity): SupervisionProcessCredential {
    return deriveSupervisionProcessKey(this.options.rootKey, this.options.instanceId, identity.role,
      identity.process_instance_id, identity.boot_nonce);
  }

  private mapDiscoveryFailure(error: unknown): unknown {
    if (!(error instanceof IngressDiscoveryError)) return error;
    return new MasterIngressControllerError(error.code, `ingress identity discovery ${error.code}`, { cause: error });
  }

  private baseUrl(): string { return `http://127.0.0.1:${this.options.controlPort}`; }

  private isRecoveryEligible(lifecycle: number): boolean {
    return !this.disconnected && lifecycle === this.lifecycleGeneration;
  }

  private assertRecoveryEligible(lifecycle: number): void {
    if (!this.isRecoveryEligible(lifecycle)) {
      throw new MasterIngressControllerError('not_attached', 'ingress recovery was stopped');
    }
  }

  private captureAdmissionHandleScope(): AdmissionHandleScope {
    return { boot: this.bootGeneration, connection: this.connectionGeneration, lifecycle: this.lifecycleGeneration };
  }

  private assertAdmissionHandleScope(scope: AdmissionHandleScope): void {
    if (scope.lifecycle !== this.lifecycleGeneration || this.disconnected) {
      throw new MasterIngressControllerError('not_attached', 'ingress admission handle is no longer active');
    }
    if (scope.boot !== this.bootGeneration) {
      throw new MasterIngressControllerError('stale_boot', 'ingress admission handle belongs to a previous ingress boot');
    }
    // A same-boot reattach may replace the HTTP client; rebind the idempotent
    // handle to that authenticated connection, but never cross a boot boundary.
    if (scope.connection !== this.connectionGeneration) scope.connection = this.connectionGeneration;
  }

  private startLeaseRenewal(): void {
    this.cancelTimer();
    this.scheduleLeaseRenewal();
  }

  private scheduleLeaseRenewal(): void {
    const lifecycle = this.lifecycleGeneration;
    const renewalInterval = Math.max(1, Math.floor(this.leaseDurationMs / 3));
    // Publication may restart the timer without renewing the lease. Keep the
    // cadence tied to the last lease ACK rather than the publication time.
    const renewalAt = this.leaseDeadline - this.leaseDurationMs + renewalInterval;
    this.leaseTimer = setTimeout(() => {
      if (!this.isRecoveryEligible(lifecycle)) return;
      void this.enqueue(async (signal) => {
        if (!this.isRecoveryEligible(lifecycle) || this.client === null || this.state !== 'attached') return;
        try {
          const leaseDeadline = this.monotonicNow() + this.leaseDurationMs;
          await this.client.lease(this.authority, this.now() + this.leaseDurationMs, this.nextSequence(signal), undefined, signal);
          throwIfAborted(signal);
          if (!this.isRecoveryEligible(lifecycle)) return;
          this.leaseDeadline = leaseDeadline;
          await this.statusNow(undefined, signal);
          if (this.disconnected || this.client === null || this.state !== 'attached') return;
          this.scheduleLeaseRenewal();
        } catch (error) {
          this.markControlRecovering(error);
          throw error;
        }
      }).catch(() => undefined);
    }, Math.max(1, Math.min(renewalInterval, renewalAt - this.monotonicNow())));
  }

  private scheduleRecovery(): void {
    if (this.disconnected || this.client === null || this.state !== 'control_recovering'
      || this.recoveryTimerScheduled) return;
    if (this.leaseTimer !== null) clearTimeout(this.leaseTimer);
    const delay = Math.min(this.leaseDurationMs, 25 * (2 ** Math.min(this.recoveryAttempt, 8)));
    this.recoveryAttempt += 1;
    this.recoveryTimerScheduled = true;
    const lifecycle = this.lifecycleGeneration;
    this.leaseTimer = setTimeout(() => {
      this.recoveryTimerScheduled = false;
      if (!this.isRecoveryEligible(lifecycle)) return;
      void this.enqueue((signal) => this.recoverNow(signal)).then(
        async (recovered) => {
          if (!this.isRecoveryEligible(lifecycle)) return;
          await this.resolvePendingAdmission();
          if (recovered) await this.invokeRecovered();
        },
        () => undefined,
      ).catch(() => undefined);
    }, delay);
  }

  private async recoverNow(signal?: AbortSignal): Promise<boolean> {
    if (this.client === null) throw new MasterIngressControllerError('not_attached', 'ingress controller is not connected');
    const lifecycle = this.lifecycleGeneration;
    this.assertRecoveryEligible(lifecycle);
    try {
      const wasRecovering = this.state === 'control_recovering';
      let newBoot = false;
      if (this.pendingPrepareRecovery === null && this.uncertainAdmission === null) {
        try {
          await this.statusNow(undefined, signal);
          this.assertRecoveryEligible(lifecycle);
        } catch (cause) {
          const event = await this.recoverNewBoot(cause, signal);
          if (event === null) throw cause;
          newBoot = true;
        }
      }
      this.assertRecoveryEligible(lifecycle);
      const renewLease = async (): Promise<void> => {
        const leaseDeadline = this.monotonicNow() + this.leaseDurationMs;
        await this.client!.lease(this.authority, this.now() + this.leaseDurationMs, this.nextSequence(signal), undefined, signal);
        throwIfAborted(signal);
        this.assertRecoveryEligible(lifecycle);
        this.leaseDeadline = leaseDeadline;
      };
      try {
        await renewLease();
      } catch (cause) {
        const event = await this.recoverNewBoot(cause, signal);
        if (event === null) throw cause;
        newBoot = true;
        await renewLease();
      }
      if (!newBoot) {
        try {
          if (this.pendingPrepareRecovery !== null) {
            this.pendingPrepareRecovery.recovering = true;
            this.pendingPrepareRecovery.outcome = await this.resolvePrepareRecovery(signal);
            throwIfAborted(signal);
          } else if (this.uncertainAdmission !== null) {
            const fenced = await this.client.fence(this.authority, this.nextSequence(signal), undefined, signal);
            throwIfAborted(signal);
            this.trustStatus(fenced);
            await this.resolveUncertain(fenced, undefined, signal, false, true);
            throwIfAborted(signal);
          }
        } catch (cause) {
          const event = await this.recoverNewBoot(cause, signal);
          if (event === null) throw cause;
          newBoot = true;
          await renewLease();
        }
      }
      try {
        await this.statusNow(undefined, signal);
      } catch (cause) {
        const event = await this.recoverNewBoot(cause, signal);
        if (event === null) throw cause;
        newBoot = true;
        await renewLease();
        await this.statusNow(undefined, signal);
      }
      const pendingRelease = this.pendingRetiredRelease;
      if (!newBoot && pendingRelease !== null) await this.releaseRetiredAfterExitProof(pendingRelease.set, undefined, signal);
      const pendingLogicalRelease = this.pendingLogicalRetiredRelease;
      if (!newBoot && pendingLogicalRelease !== null) {
        try { await this.releaseLogicalRetiredAdmission(pendingLogicalRelease.set, undefined, signal); }
        catch (error) {
          if (!(error instanceof SupervisionProtocolError) || (error.code as string) !== 'admission_busy') throw error;
        }
      }
      const recoveredStatus = this.trustedStatus;
      if (!newBoot && recoveredStatus !== null && recoveredStatus.registry.retired.length > 0) {
        this.setState('control_recovering');
        this.scheduleRecovery();
        return false;
      }
      if (this.disconnected || this.client === null) return false;
      this.setState('attached');
      this.recoveryAttempt = 0;
      this.scheduleLeaseRenewal();
      if (this.recoveryCallbackRunning) {
        this.recoveryCallbackPending = true;
        return false;
      }
      if (!newBoot && wasRecovering) this.queueRecoveryEvent({ kind: 'same_boot', token: this.bootGeneration });
      return wasRecovering || newBoot;
    } catch (cause) {
      this.markControlRecovering(cause);
      throw cause;
    }
  }

  private async recoverNewBoot(_cause: unknown, signal?: AbortSignal): Promise<MasterIngressRecoveryEvent | null> {
    const lifecycle = this.lifecycleGeneration;
    if (!this.isRecoveryEligible(lifecycle)) return null;
    const previous = this.authenticatedIngressIdentity;
    if (previous === null) return null;
    let candidate: ProcessIdentity;
    try {
      candidate = await discoverIngressIdentity(this.baseUrl(), this.fetch, DISCOVERY_TIMEOUT_MS, signal);
    } catch (error) {
      if (!(error instanceof IngressDiscoveryError) || error.code !== 'unavailable') throw error;
      if (!this.isRecoveryEligible(lifecycle)) return null;
      return this.spawnAndAttach(previous, signal);
    }
    if (!this.isRecoveryEligible(lifecycle)) return null;
    if (candidate.role !== 'ingress'
      || (candidate.process_instance_id === previous.process_instance_id && candidate.boot_nonce === previous.boot_nonce)) {
      return null;
    }
    if (!this.isRecoveryEligible(lifecycle)) return null;
    const client = new IngressControllerClient({ baseUrl: this.baseUrl(), credential: this.credential(candidate), fetch: this.fetch });
    await client.identity(signal);
    if (!this.isRecoveryEligible(lifecycle)) return null;
    const challenge = await client.challenge(this.authority, randomUUID(), 1, signal);
    if (!this.isRecoveryEligible(lifecycle)) return null;
    await client.attach(challenge, this.authority, this.nextSequence(signal), randomUUID(), signal);
    if (!this.isRecoveryEligible(lifecycle)) return null;
    const attachedStatus = await client.status(this.authority, this.nextSequence(signal), signal);
    if (!this.isRecoveryEligible(lifecycle)) return null;
    const captured = await this.captureIngressIdentity(attachedStatus, candidate);
    await this.requireOwnershipRelease(candidate);
    if (!this.isRecoveryEligible(lifecycle)) return null;
    return this.acceptNewBoot(previous, candidate, client, attachedStatus, 'adopted', captured);
  }

  private acceptNewBoot(
    previous: ProcessIdentity,
    current: ProcessIdentity,
    client = this.client!,
    attachedStatus = this.trustedStatus!,
    origin: MasterIngressControllerOrigin,
    captured: CapturedProcessIdentity | null = null,
  ): Extract<MasterIngressRecoveryEvent, { readonly kind: 'new_boot' }> {
    this.resetForNewBoot();
    this.client = client;
    if (origin === 'adopted') {
      this.child = null;
      this.ingressOrigin = 'adopted';
    } else {
      this.ingressOrigin = 'spawned';
    }
    this.authenticatedIngressIdentity = current;
    this.capturedIngressIdentity = captured;
    this.connectionGeneration += 1;
    this.sessionPublicationAllowed = true;
    const event = { kind: 'new_boot' as const, previous, current, token: this.bootGeneration };
    this.recoveryTokenActive = true;
    // The recovery gate must observe the authenticated session before any state/trust observers run.
    this.options.onNewBootAccepted?.(event);
    this.trustStatus(attachedStatus);
    this.setState('attached');
    this.queueRecoveryEvent(event);
    return event;
  }

  private resetForNewBoot(): void {
    // A fresh ingress registry is not evidence about commands sent to the old boot.
    this.pendingAdmission = null;
    this.pendingPrepareRecovery = null;
    this.uncertainAdmission = null;
    this.pendingRetiredRelease = null;
    this.pendingLogicalRetiredRelease = null;
    this.pendingInPlaceAdmission = null;
    // The previous boot's OS identity is stale; only a fresh capture may repopulate it.
    this.capturedIngressIdentity = null;
    this.bootGeneration += 1;
  }

  private assertCurrentRecoveryToken(token: IngressBootRecoveryToken): void {
    if (!this.recoveryTokenActive || token !== this.bootGeneration) {
      throw new MasterIngressControllerError('stale_boot', 'ingress boot recovery token is stale');
    }
  }

  private queueRecoveryEvent(event: MasterIngressRecoveryEvent): void {
    if (event.kind === 'new_boot') {
      const merge = (first: Extract<MasterIngressRecoveryEvent, { readonly kind: 'new_boot' }>, latest: typeof first) => ({
        kind: 'new_boot' as const, previous: first.previous, current: latest.current, token: latest.token,
      });
      if (this.recoveryCallbackRunning) {
        this.pendingNewBootEvent = this.pendingNewBootEvent === null
          ? event : merge(this.pendingNewBootEvent, event);
        this.recoveryCallbackPending = true;
        return;
      }
      if (this.recoveryEvent?.kind === 'new_boot') {
        this.recoveryEvent = merge(this.recoveryEvent, event);
        return;
      }
      if (this.recoveryEvent === null && this.retryRecoveryEvent?.kind === 'new_boot') {
        this.retryRecoveryEvent = merge(this.retryRecoveryEvent, event);
        return;
      }
      if (this.recoveryEvent === null && this.retryRecoveryEvent === null) {
        this.recoveryEvent = event;
        return;
      }
      this.pendingNewBootEvent = this.pendingNewBootEvent === null
        ? event : merge(this.pendingNewBootEvent, event);
      this.recoveryCallbackPending = true;
      return;
    }
    if (this.recoveryCallbackRunning || this.recoveryEvent !== null || this.retryRecoveryEvent !== null) {
      this.pendingSameBoot = event.token ?? this.bootGeneration;
      this.recoveryCallbackPending = true;
      return;
    }
    this.recoveryEvent = event;
  }

  private takeNextRecoveryEvent(includeRetry = true): MasterIngressRecoveryEvent | null {
    if (this.pendingNewBootEvent !== null) {
      const event = this.pendingNewBootEvent;
      this.pendingNewBootEvent = null;
      return event;
    }
    if (includeRetry && this.retryRecoveryEvent?.kind === 'new_boot'
      && this.retryRecoveryEvent.token === this.bootGeneration) {
      const event = this.retryRecoveryEvent;
      this.retryRecoveryEvent = null;
      return event;
    }
    if (this.pendingSameBoot) {
      const token = this.pendingSameBoot;
      this.pendingSameBoot = null;
      return { kind: 'same_boot', token };
    }
    if (!includeRetry) return null;
    const retry = this.retryRecoveryEvent;
    this.retryRecoveryEvent = null;
    if (retry?.kind === 'new_boot' && retry.token !== this.bootGeneration) return null;
    return retry;
  }

  private markControlRecovering(_cause: unknown): void {
    this.clearFreshness();
    if (this.disconnected || this.client === null) return;
    this.setState('control_recovering');
    this.scheduleRecovery();
  }

  private async invokeRecovered(): Promise<void> {
    if (this.options.onRecovered === undefined || this.disconnected) return;
    if (this.recoveryCallbackRunning) {
      this.recoveryCallbackPending = true;
      return;
    }
    this.recoveryCallbackRunning = true;
    try {
      do {
        this.recoveryCallbackPending = false;
        let event = this.recoveryEvent ?? this.takeNextRecoveryEvent();
        if (event === null) {
          event = { kind: 'same_boot', token: this.bootGeneration };
          this.recoveryEvent = event;
        }
        const result = await this.options.onRecovered(event);
        const currentToken = event.token === this.bootGeneration;
        if (!currentToken) {
          if (this.recoveryEvent === event) this.recoveryEvent = null;
          const next = this.takeNextRecoveryEvent();
          if (next === null) return;
          this.recoveryEvent = next;
          continue;
        }
        if (result === 'retryable') {
          if (this.recoveryEvent === event) {
            this.recoveryEvent = null;
            this.retryRecoveryEvent = event;
          }
          const next = this.takeNextRecoveryEvent(false);
          if (next !== null) {
            this.recoveryEvent = next;
            continue;
          }
          this.markControlRecovering(new MasterIngressControllerError('control_recovering', 'recovery task is retryable'));
          return;
        }
        if (result === 'fatal') {
          this.clearFreshness();
          this.cancelTimer();
          this.sessionPublicationAllowed = false;
          this.recoveryTokenActive = false;
          this.setState('control_recovering');
          return;
        }
        if (this.recoveryEvent === event) this.recoveryEvent = null;
        if (event.kind === 'new_boot' && this.pendingNewBootEvent === null) this.recoveryTokenActive = false;
        const next = this.takeNextRecoveryEvent();
        if (next !== null) this.recoveryEvent = next;
      } while (this.recoveryCallbackPending && !this.disconnected);
    } catch (cause) {
      this.recoveryCallbackPending = false;
      this.markControlRecovering(cause);
      throw cause;
    } finally {
      this.recoveryCallbackRunning = false;
    }
  }

  private async resolvePendingAdmission(signal?: AbortSignal): Promise<void> {
    const uncertain = this.uncertainAdmission;
    if (uncertain?.pendingResolution !== null && uncertain?.pendingResolution !== undefined) {
      await this.resolveAdmission(uncertain.target, uncertain.pendingResolution, undefined, signal);
    }
  }

  private cancelTimer(): void {
    if (this.leaseTimer !== null) clearTimeout(this.leaseTimer);
    this.leaseTimer = null;
    this.recoveryTimerScheduled = false;
  }

  private requireMutation(): void {
    if (this.client === null || this.state !== 'attached') {
      throw new MasterIngressControllerError(this.state === 'control_recovering' ? 'control_recovering' : 'not_attached', 'ingress mutation is unavailable');
    }
    if (this.uncertainAdmission !== null
      || this.pendingPrepareRecovery?.recovering === true
      || this.pendingRetiredRelease !== null
      || this.pendingLogicalRetiredRelease !== null
      || (this.trustedStatus !== null && this.trustedStatus.registry.retired.length !== 0)
      || (this.trustedStatus !== null && (this.trustedStatus.registry.logical_retired?.length ?? 0) !== 0)) {
      throw new MasterIngressControllerError('control_recovering', 'retired ingress admission release is pending');
    }
  }

  private nextSequence(signal?: AbortSignal): number {
    throwIfAborted(signal);
    const next = this.sequence;
    this.sequence += 1;
    return next;
  }

  private rotateQueueGeneration(reason: unknown): void {
    const oldGeneration = this.queueGenerationController;
    oldGeneration.abort(reason);
    this.queueGeneration += 1;
    this.queueGenerationController = new AbortController();
    this.queue = Promise.resolve();
  }

  private enqueueTask<Result>(operation: (signal: AbortSignal) => Promise<Result>, parentSignal?: AbortSignal, executionDeadlineMs?: number): QueueTask<Result> {
    const generation = this.queueGeneration;
    const generationSignal = this.queueGenerationController.signal;
    const itemController = new AbortController();
    const signals = [generationSignal, itemController.signal, parentSignal]
      .filter((signal): signal is AbortSignal => signal !== undefined);
    const signalController = new AbortController();
    const forward = (signal: AbortSignal): void => {
      if (!signalController.signal.aborted) signalController.abort(signal.reason);
    };
    const listeners = signals.map((signal) => {
      const listener = () => forward(signal);
      if (signal.aborted) listener();
      else signal.addEventListener('abort', listener, { once: true });
      return { signal, listener };
    });
    const deadlineAt = this.monotonicNow() + this.startupTimeoutMs;
    const deadlineReason = new MasterIngressControllerError('control_recovering', 'ingress control queue deadline expired');
    const abortGeneration = (): void => {
      itemController.abort(deadlineReason);
      if (generation === this.queueGeneration) {
        this.rotateQueueGeneration(deadlineReason);
        this.markControlRecovering(deadlineReason);
      }
    };
    let started = false;
    let deadlineTimer: ReturnType<typeof setTimeout> | null = null;
    let executionTimer: ReturnType<typeof setTimeout> | null = null;
    deadlineTimer = setTimeout(() => {
      if (started) return;
      abortGeneration();
    }, Math.max(0, deadlineAt - this.monotonicNow()));
    const pending = this.queue.then(() => {
      started = true;
      if (deadlineTimer !== null) clearTimeout(deadlineTimer);
      if (executionDeadlineMs !== undefined) executionTimer = setTimeout(abortGeneration, executionDeadlineMs);
      throwIfAborted(signalController.signal);
      return operation(signalController.signal);
    }, () => {
      started = true;
      if (deadlineTimer !== null) clearTimeout(deadlineTimer);
      if (executionDeadlineMs !== undefined) executionTimer = setTimeout(abortGeneration, executionDeadlineMs);
      throwIfAborted(signalController.signal);
      return operation(signalController.signal);
    });
    const quiesced = pending.then(() => undefined, () => undefined);
    this.queue = quiesced;
    void quiesced.then(() => {
      if (deadlineTimer !== null) clearTimeout(deadlineTimer);
      if (executionTimer !== null) clearTimeout(executionTimer);
      for (const { signal, listener } of listeners) signal.removeEventListener('abort', listener);
    });
    let rejectPublic!: (reason: unknown) => void;
    const cancelled = new Promise<never>((_, reject) => { rejectPublic = reject; });
    const onAbort = (): void => rejectPublic(signalController.signal.reason);
    if (signalController.signal.aborted) onAbort();
    else signalController.signal.addEventListener('abort', onAbort, { once: true });
    const result = Promise.race([pending, cancelled]) as Promise<Result>;
    const publicResult = result.finally(() => {
      signalController.signal.removeEventListener('abort', onAbort);
    });
    return { result: publicResult, quiesced, signal: signalController.signal };
  }

  /** Serialized with worker-set mutations and authenticated by supervision commands. */
  publishRuntimeState(publication: DataAdmissionPublication, signal?: AbortSignal): Promise<unknown> {
    return this.enqueue(inner => this.command('/data-admission/publish', publication, undefined, inner), signal);
  }

  freezeRuntimeState(signal?: AbortSignal): Promise<unknown> {
    return this.enqueue(inner => this.command('/data-admission/freeze', null, undefined, inner), signal);
  }

  freezePluginKey(plugin: string, keyId: string, signal?: AbortSignal): Promise<unknown> {
    return this.enqueue(inner => this.command('/data-admission/freeze-scope', {plugin, keyId}, undefined, inner), signal);
  }

  queryRuntimeState(signal?: AbortSignal): Promise<unknown> {
    return this.enqueue(async inner => (await this.statusNow(undefined, inner)).dataAdmission ?? {version:0,blocked:true}, signal);
  }

  private enqueue<Result>(operation: (signal: AbortSignal) => Promise<Result>, parentSignal?: AbortSignal): Promise<Result> {
    return this.enqueueTask(operation, parentSignal).result;
  }

  private async command(path: string, body: unknown, scope?: AdmissionHandleScope, signal?: AbortSignal): Promise<unknown> {
    if (scope !== undefined) this.assertAdmissionHandleScope(scope);
    throwIfAborted(signal);
    if (this.client === null) throw new MasterIngressControllerError('not_attached', 'ingress controller is not connected');
    const resolvingPreparedAdmission = path === '/commit' && this.uncertainAdmission !== null;
    const abortingPreparedAdmission = path === '/abort' && scope !== undefined && this.uncertainAdmission === null;
    if (path !== '/shutdown' && path !== '/release-retired' && path !== '/release-logical-retired' && path !== '/admission/fence'
      && !resolvingPreparedAdmission && !abortingPreparedAdmission && this.state !== 'attached') {
      throw new MasterIngressControllerError('control_recovering', 'ingress mutations are paused');
    }
    try {
      const client = this.client;
      const result = await client.command(this.authority, this.nextSequence(signal), path, body, undefined, signal);
      throwIfAborted(signal);
      if (scope !== undefined) this.assertAdmissionHandleScope(scope);
      return result;
    } catch (error) {
      if (error instanceof SupervisionProtocolError && (error.code as string) === 'admission_busy') throw error;
      this.clearFreshness();
      this.markControlRecovering(error);
      throw error;
    }
  }

  private clearFreshness(): void {
    this.trustedStatus = null;
    this.trustedStatusAt = -1;
    this.trustedStatusAuthority = null;
    this.leaseDeadline = 0;
    this.notifyEligibilityChange();
  }

  private beginUncertainAdmission(set: AdmissionSet, dataAdmission?: CandidateDataAdmission, mode: AdmissionTransitionMode = 'replacement'): void {
    const identity = admissionSetIdentity(set);
    if (this.uncertainAdmission !== null) {
      if (this.uncertainAdmission.identity !== identity) {
        throw new MasterIngressControllerError('outcome_unknown', 'a different uncertain admission is already being resolved');
      }
      if (this.uncertainAdmission.mode !== mode || !canonicalJsonEquals(this.uncertainAdmission.dataAdmission, dataAdmission)) {
        throw new MasterIngressControllerError('outcome_unknown', 'uncertain admission policy changed');
      }
      return;
    }
    this.uncertainAdmission = {
      target: set,
      identity,
      previousActive: this.trustedStatus?.registry.active ?? null,
      ...(dataAdmission === undefined ? {} : { dataAdmission: structuredClone(dataAdmission) }),
      mode,
      pendingResolution: null,
      resolutionPromise: null,
    };
  }

  private sendAdmissionCommit(set: AdmissionSet, dataAdmission?: CandidateDataAdmission, mode: AdmissionTransitionMode = 'replacement',
    scope?: AdmissionHandleScope, signal?: AbortSignal): Promise<unknown> {
    if (mode === 'in_place') {
      return this.command('/commit', dataAdmission === undefined ? { admission: set, mode: 'in_place' } : { admission: set, dataAdmission, mode: 'in_place' }, scope, signal);
    }
    return this.command('/commit', dataAdmission === undefined ? set : { admission: set, dataAdmission }, scope, signal);
  }

  private beginPrepareRecovery(set: AdmissionSet): void {
    const identity = admissionSetIdentity(set);
    if (this.pendingPrepareRecovery !== null) {
      if (this.pendingPrepareRecovery.identity !== identity) {
        throw new MasterIngressControllerError('outcome_unknown', 'a different prepare admission is already recovering');
      }
      return;
    }
    this.pendingPrepareRecovery = { target: set, identity, outcome: null, recovering: false };
  }

  private async commitAdmission(set: AdmissionSet, scope?: AdmissionHandleScope, signal?: AbortSignal): Promise<'committed' | 'not_committed'> {
    if (scope !== undefined) this.assertAdmissionHandleScope(scope);
    const uncertain = this.uncertainAdmission;
    if (!uncertain || uncertain.identity !== admissionSetIdentity(set)) this.admissionOutcomeUnknown('ingress commit identity is no longer pending');
    let status: IngressStatusPayload;
    try {
      await this.sendAdmissionCommit(set, uncertain.dataAdmission, uncertain.mode, scope, signal);
      status = await this.statusNow(scope, signal);
    } catch (cause) {
      throwIfAborted(signal);
      status = await this.statusAfterFailure(cause, scope, signal);
    }
    throwIfAborted(signal);
    if (scope !== undefined) this.assertAdmissionHandleScope(scope);
    const outcome = await this.resolveUncertain(status, scope, signal);
    if (outcome !== null) return outcome;
    this.admissionOutcomeUnknown('ingress commit was not confirmed active', status);
  }

  private async resolveAdmission(target: AdmissionSet, outcome: 'committed' | 'not_committed', scope?: AdmissionHandleScope, signal?: AbortSignal): Promise<void> {
    if (scope !== undefined) this.assertAdmissionHandleScope(scope);
    throwIfAborted(signal);
    const uncertain = this.uncertainAdmission;
    if (uncertain === null || uncertain.identity !== admissionSetIdentity(target)) {
      throw new MasterIngressControllerError('outcome_unknown', 'admission resolution identity is no longer current');
    }
    if (uncertain.pendingResolution !== null && uncertain.pendingResolution !== outcome) {
      throw new MasterIngressControllerError('outcome_unknown', 'admission resolution conflicts with pending resolution');
    }
    uncertain.pendingResolution = outcome;
    if (uncertain.resolutionPromise !== null) return uncertain.resolutionPromise;
    const resolution = (async () => {
      if (scope !== undefined) this.assertAdmissionHandleScope(scope);
      const previousActive = outcome === 'not_committed' ? this.trustedStatus?.registry.active ?? uncertain.previousActive : uncertain.previousActive;
      await this.options.onAdmissionResolved?.({ target: uncertain.target, outcome, previousActive });
      throwIfAborted(signal);
      if (scope !== undefined) this.assertAdmissionHandleScope(scope);
      if (this.uncertainAdmission === uncertain) this.uncertainAdmission = null;
    })();
    uncertain.resolutionPromise = resolution;
    try { await resolution; throwIfAborted(signal); }
    catch (cause) {
      uncertain.resolutionPromise = null;
      this.markControlRecovering(cause);
      throw cause;
    }
  }

  private async resolveUncertain(status: IngressStatusPayload, scope?: AdmissionHandleScope, signal?: AbortSignal, fenceFirst = false, alreadyFenced = false): Promise<'committed' | 'not_committed' | null> {
    if (scope !== undefined) this.assertAdmissionHandleScope(scope);
    throwIfAborted(signal);
    const uncertain = this.uncertainAdmission;
    if (uncertain === null || this.resolvingUncertain) return null;
    const targetIdentity = uncertain.identity;
    this.resolvingUncertain = true;
    try {
      if (fenceFirst) {
        if (this.client === null) this.admissionOutcomeUnknown('ingress fence client is unavailable', status);
        const fenced = await this.client!.fence(this.authority, this.nextSequence(signal), undefined, signal);
        throwIfAborted(signal);
        this.trustStatus(fenced);
        status = fenced;
      }
      if (status.registry.active !== null && admissionSetIdentity(status.registry.active) === targetIdentity) {
        uncertain.pendingResolution = 'committed';
        return 'committed';
      }
      if (status.registry.prepared !== null && admissionSetIdentity(status.registry.prepared) === targetIdentity) {
        try { await this.sendAdmissionCommit(uncertain.target, uncertain.dataAdmission, uncertain.mode, scope, signal); }
        catch (cause) { throwIfAborted(signal); await this.statusAfterFailure(cause, scope, signal); }
        throwIfAborted(signal);
        const confirmed = await this.statusNow(scope, signal);
        if (confirmed.registry.active !== null && admissionSetIdentity(confirmed.registry.active) === targetIdentity) {
          uncertain.pendingResolution = 'committed';
          return 'committed';
        }
        if (confirmed.registry.prepared !== null && admissionSetIdentity(confirmed.registry.prepared) === targetIdentity) {
          this.admissionOutcomeUnknown('prepared ingress commit remains unresolved', confirmed);
        }
        if (confirmed.registry.prepared === null && (confirmed.registry.active === null
          || admissionSetIdentity(confirmed.registry.active) !== targetIdentity)) {
          uncertain.pendingResolution = 'not_committed';
          return 'not_committed';
        }
      }
      if ((fenceFirst || alreadyFenced) && status.registry.prepared === null && (status.registry.active === null
        || admissionSetIdentity(status.registry.active) !== targetIdentity)) {
        uncertain.pendingResolution = 'not_committed';
        return 'not_committed';
      }
      if (this.client === null) this.admissionOutcomeUnknown('ingress fence client is unavailable', status);
      try {
        const client = this.client;
        await client.fence(this.authority, this.nextSequence(signal), undefined, signal);
        throwIfAborted(signal);
        if (scope !== undefined) this.assertAdmissionHandleScope(scope);
        const fenced = await this.statusNow(scope, signal);
        if (fenced.registry.active !== null && admissionSetIdentity(fenced.registry.active) === targetIdentity) {
          uncertain.pendingResolution = 'committed';
          return 'committed';
        }
        if (fenced.registry.prepared !== null && admissionSetIdentity(fenced.registry.prepared) === targetIdentity) {
          try { await this.sendAdmissionCommit(uncertain.target, uncertain.dataAdmission, uncertain.mode, scope, signal); }
          catch (cause) { throwIfAborted(signal); await this.statusAfterFailure(cause, scope, signal); }
          throwIfAborted(signal);
          const committed = await this.statusNow(scope, signal);
          if (committed.registry.active !== null && admissionSetIdentity(committed.registry.active) === targetIdentity) {
            uncertain.pendingResolution = 'committed';
            return 'committed';
          }
          if (committed.registry.prepared === null) {
            uncertain.pendingResolution = 'not_committed';
            return 'not_committed';
          }
          this.admissionOutcomeUnknown('prepared ingress commit remains unresolved after fence', committed);
        }
        if (fenced.registry.prepared === null && (fenced.registry.active === null
          || admissionSetIdentity(fenced.registry.active) !== targetIdentity)) {
          uncertain.pendingResolution = 'not_committed';
          return 'not_committed';
        }
        this.admissionOutcomeUnknown('conflicting ingress admission state after fence', fenced);
      } catch (cause) {
        this.admissionOutcomeUnknown('ingress admission fence outcome is unknown', cause);
      }
      this.admissionOutcomeUnknown('conflicting ingress admission state', status);
    } finally {
      this.resolvingUncertain = false;
    }
  }

  private async resolvePrepareRecovery(signal?: AbortSignal): Promise<'active' | 'prepared' | 'absent'> {
    const pending = this.pendingPrepareRecovery;
    if (pending === null || this.client === null) throw new MasterIngressControllerError('outcome_unknown', 'prepare recovery identity is unavailable');
    const fenced = await this.client.fence(this.authority, this.nextSequence(signal), undefined, signal);
    throwIfAborted(signal);
    this.trustStatus(fenced);
    if (fenced.registry.active !== null && admissionSetIdentity(fenced.registry.active) === pending.identity) return 'active';
    if (fenced.registry.prepared !== null && admissionSetIdentity(fenced.registry.prepared) === pending.identity) return 'prepared';
    if (fenced.registry.prepared === null
      && (fenced.registry.active === null || admissionSetIdentity(fenced.registry.active) !== pending.identity)) return 'absent';
    this.admissionOutcomeUnknown('prepare recovery status has a conflicting identity', fenced);
  }

  private async releaseRetiredAfterExitProof(previousActive: AdmissionSet | null, scope?: AdmissionHandleScope, signal?: AbortSignal): Promise<void> {
    if (scope !== undefined) this.assertAdmissionHandleScope(scope);
    throwIfAborted(signal);
    const pending = this.pendingRetiredRelease;
    const set = previousActive ?? pending?.set ?? null;
    if (set === null) return;
    const identity = admissionSetIdentity(set);
    if (pending !== null && pending.identity !== identity) {
      throw new MasterIngressControllerError('invalid_options', 'a different retired admission release is pending');
    }
    this.pendingRetiredRelease = { identity, set };
    try {
      let status = await this.releaseRetiredAttempt(set, scope, signal);
      throwIfAborted(signal);
      if (status.registry.retired.some((candidate) => admissionSetIdentity(candidate) === identity)) {
        status = await this.releaseRetiredAttempt(set, scope, signal);
        throwIfAborted(signal);
        if (status.registry.retired.some((candidate) => admissionSetIdentity(candidate) === identity)) {
          this.admissionOutcomeUnknown('retired admission release was not confirmed', status);
        }
      }
      this.pendingRetiredRelease = null;
      this.trustStatus(status);
      if (status.state === 'attached' && !this.disconnected && this.client !== null) {
        this.setState('attached');
        this.recoveryAttempt = 0;
        this.startLeaseRenewal();
      }
    } catch (error) {
      if (error instanceof SupervisionProtocolError) {
        this.pendingRetiredRelease = null;
        throw error;
      }
      if (error instanceof MasterIngressControllerError && error.code === 'outcome_unknown') throw error;
      this.admissionOutcomeUnknown('retired admission release outcome is unknown', error);
    }
  }

  private async releaseLogicalRetiredAdmission(target: AdmissionSet, scope?: AdmissionHandleScope, signal?: AbortSignal): Promise<void> {
    if (scope !== undefined) this.assertAdmissionHandleScope(scope);
    throwIfAborted(signal);
    const pending = this.pendingLogicalRetiredRelease;
    const identity = admissionSetIdentity(target);
    if (pending !== null && pending.identity !== identity) {
      throw new MasterIngressControllerError('invalid_options', 'a different logically retired admission release is pending');
    }
    this.pendingLogicalRetiredRelease = { identity, set: target };
    try {
      let status = await this.releaseLogicalRetiredAttempt(target, scope, signal);
      throwIfAborted(signal);
      if ((status.registry.logical_retired ?? []).some((entry) => admissionSetIdentity(entry.admission) === identity)) {
        status = await this.releaseLogicalRetiredAttempt(target, scope, signal);
        throwIfAborted(signal);
        if ((status.registry.logical_retired ?? []).some((entry) => admissionSetIdentity(entry.admission) === identity)) {
          this.admissionOutcomeUnknown('logically retired admission release was not confirmed', status);
        }
      }
      this.pendingLogicalRetiredRelease = null;
      this.trustStatus(status);
      if (status.state === 'attached' && !this.disconnected && this.client !== null && status.registry.retired.length === 0) {
        this.setState('attached');
        this.recoveryAttempt = 0;
        this.startLeaseRenewal();
      }
    } catch (error) {
      if (error instanceof SupervisionProtocolError) {
        this.pendingLogicalRetiredRelease = null;
        throw error;
      }
      if (error instanceof MasterIngressControllerError && error.code === 'outcome_unknown') throw error;
      this.admissionOutcomeUnknown('logically retired admission release outcome is unknown', error);
    }
  }

  private async releaseLogicalRetiredAttempt(set: AdmissionSet, scope?: AdmissionHandleScope, signal?: AbortSignal): Promise<IngressStatusPayload> {
    try {
      await this.command('/release-logical-retired', set, scope, signal);
      return await this.statusNow(scope, signal);
    } catch (cause) {
      throwIfAborted(signal);
      if (cause instanceof SupervisionProtocolError) throw cause;
      try {
        return await this.statusNow(scope, signal);
      } catch (statusError) {
        throwIfAborted(signal);
        if (statusError instanceof SupervisionProtocolError) throw statusError;
        this.markControlRecovering(statusError);
        throw new MasterIngressControllerError('outcome_unknown', 'logically retired admission release status is unknown', {
          cause: new AggregateError([cause, statusError], 'logically retired admission release and status failed'),
        });
      }
    }
  }

  private async releaseRetiredAttempt(set: AdmissionSet, scope?: AdmissionHandleScope, signal?: AbortSignal): Promise<IngressStatusPayload> {
    try {
      await this.command('/release-retired', set, scope, signal);
      return await this.statusNow(scope, signal);
    } catch (cause) {
      throwIfAborted(signal);
      if (cause instanceof SupervisionProtocolError) throw cause;
      try {
        return await this.statusNow(scope, signal);
      } catch (statusError) {
        throwIfAborted(signal);
        if (statusError instanceof SupervisionProtocolError) throw statusError;
        this.markControlRecovering(statusError);
        throw new MasterIngressControllerError('outcome_unknown', 'retired admission release status is unknown', {
          cause: new AggregateError([cause, statusError], 'retired admission release and status failed'),
        });
      }
    }
  }

  private admissionOutcomeUnknown(message: string, cause?: unknown): never {
    this.markControlRecovering(cause);
    throw new MasterIngressControllerError('outcome_unknown', message, { cause });
  }

  private safeToAbort(status: IngressStatusPayload, targetIdentity: string): boolean {
    return status.registry.prepared === null
      && [status.registry.active, ...status.registry.retired,
        ...(status.registry.logical_retired ?? []).map((entry) => entry.admission)]
        .every(set => set === null || admissionSetIdentity(set) !== targetIdentity);
  }

  private async abortAdmission(set: AdmissionSet, scope?: AdmissionHandleScope): Promise<void> {
    await this.enqueue(async (signal) => {
      const identity = admissionSetIdentity(set);
      const abort = async () => {
        try {
          await this.command('/abort', set, scope, signal);
          return await this.statusNow(scope, signal);
        } catch (cause) {
          throwIfAborted(signal);
          return this.statusAfterFailure(cause, scope, signal);
        }
      };
      let status = await abort();
      if (status.registry.prepared && admissionSetIdentity(status.registry.prepared) === identity) status = await abort();
      if (!this.safeToAbort(status, identity)) this.admissionOutcomeUnknown('ingress abort was not confirmed', status);
    });
  }

  private async statusAfterFailure(cause: unknown, scope?: AdmissionHandleScope, signal?: AbortSignal): Promise<IngressStatusPayload> {
    if (scope !== undefined) this.assertAdmissionHandleScope(scope);
    throwIfAborted(signal);
    try {
      if (this.client === null) throw new MasterIngressControllerError('not_attached', 'ingress controller is not connected');
      const client = this.client;
      const status = await client.status(this.authority, this.nextSequence(signal), signal);
      throwIfAborted(signal);
      if (scope !== undefined) this.assertAdmissionHandleScope(scope);
      this.trustStatus(status);
      return status;
    }
    catch (statusError) {
      this.markControlRecovering(statusError);
      throw new MasterIngressControllerError('outcome_unknown', 'ingress status could not resolve a command outcome', {
        cause: new AggregateError([cause, statusError], 'ingress command and status failed'),
      });
    }
  }

  private trustStatus(status: IngressStatusPayload): void {
    this.admissionSequence = Math.max(this.admissionSequence,
      status.registry.active?.admission_sequence ?? 0,
      status.registry.prepared?.admission_sequence ?? 0,
      ...status.registry.retired.map((set) => set.admission_sequence),
      ...(status.registry.logical_retired ?? []).map((entry) => entry.admission.admission_sequence));
    this.trustedStatus = status;
    this.trustedStatusAt = this.monotonicNow();
    this.trustedStatusAuthority = { ...this.authority };
    this.notifyEligibilityChange();
  }

  private setState(state: MasterIngressControllerState): void {
    if (this.state === state) return;
    this.state = state;
    for (const listener of [...this.stateListeners]) {
      try { listener(state); } catch { /* state observers must not affect ingress control */ }
    }
    this.notifyEligibilityChange();
  }

  private notifyEligibilityChange(): void {
    for (const listener of [...this.eligibilityListeners]) {
      try { listener(); } catch { /* eligibility observers must not affect ingress control */ }
    }
  }

  private toAdmissionSet(workers: readonly ServingConfigWorker[], websocketMaxConnections: number | null, websocketMaxMessageBytes: number,
    requestLogCollectorEntry?: string): AdmissionSet {
    const set = this.buildAdmissionSet(workers, websocketMaxConnections, websocketMaxMessageBytes, requestLogCollectorEntry, this.admissionSequence + 1);
    this.admissionSequence = set.admission_sequence;
    return set;
  }

  /** Builds a candidate admission set without reserving an admission sequence. */
  private buildAdmissionSet(workers: readonly ServingConfigWorker[], websocketMaxConnections: number | null, websocketMaxMessageBytes: number,
    requestLogCollectorEntry: string | undefined, admissionSequence: number): AdmissionSet {
    if (!Number.isSafeInteger(websocketMaxMessageBytes) || websocketMaxMessageBytes < 1
      || websocketMaxMessageBytes > MAX_WEBSOCKET_MAX_MESSAGE_BYTES) {
      throw new MasterIngressControllerError('invalid_options', 'WebSocket message limit is invalid');
    }
    if (websocketMaxConnections !== null && (!Number.isSafeInteger(websocketMaxConnections)
      || websocketMaxConnections < 1 || websocketMaxConnections > 0x7fffffff)) {
      throw new MasterIngressControllerError('invalid_options', 'WebSocket connection limit is invalid');
    }
    if (workers.length === 0) throw new MasterIngressControllerError('invalid_options', 'cannot admit an empty worker set');
    const first = workers[0]!;
    if (!validateDigest(first.content_hash) || !validateDigest(first.plugin_catalog_hash)) {
      throw new MasterIngressControllerError('invalid_options', 'worker admission digest is invalid');
    }
    const masterGeneration = first.process.identity.master_generation;
    const ordered = workers.map((worker) => {
      if (worker.process.identity.master_generation !== masterGeneration
        || worker.revision !== first.revision || worker.content_hash !== first.content_hash
        || worker.plugin_catalog_hash !== first.plugin_catalog_hash
        || worker.process.slot !== worker.process.identity.worker_slot
        || typeof worker.boot_nonce !== 'string' || !isLowercaseUuid(worker.boot_nonce)
        || !Number.isSafeInteger(worker.private_port) || worker.private_port <= 0 || worker.private_port > 65_535) {
        throw new MasterIngressControllerError('invalid_options', 'worker admission evidence is mixed');
      }
      return {
        master_generation: masterGeneration,
        worker_instance_id: worker.process.identity.worker_instance_id,
        boot_nonce: worker.boot_nonce,
        worker_slot: worker.process.identity.worker_slot,
        private_port: worker.private_port,
      };
    }).sort((left, right) => left.worker_slot - right.worker_slot);
    const slots = new Set(ordered.map(({ worker_slot }) => worker_slot));
    const ports = new Set(ordered.map(({ private_port }) => private_port));
    const workerIds = new Set(ordered.map(({ worker_instance_id }) => worker_instance_id));
    if (slots.size !== ordered.length || ports.size !== ordered.length || workerIds.size !== ordered.length
      || ordered.some((worker, index) => worker.worker_slot !== index)) {
      throw new MasterIngressControllerError('invalid_options', 'worker admission slots or ports are not unique');
    }
    return {
      master_generation: masterGeneration,
      admission_sequence: admissionSequence,
      revision: first.revision,
      content_hash: first.content_hash as Sha256Digest,
      plugin_catalog_hash: first.plugin_catalog_hash as Sha256Digest,
      websocket_max_connections: websocketMaxConnections,
      websocket_max_message_bytes: websocketMaxMessageBytes,
      ...(requestLogCollectorEntry === undefined ? {} : { request_log_collector_entry: requestLogCollectorEntry }),
      workers: ordered,
    };
  }
}
