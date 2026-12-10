import type { MasterPublicationOutcome } from '../config-publication';
import { MasterRuntimeError } from './runtime-contracts';

type MasterLifecycleMilestone = 'booting' | 'started' | 'publication_eligible' | 'ready';
type MasterLifecycleStage = MasterLifecycleMilestone | 'stopping';
type PublicationGateState = 'open' | 'blocked' | 'fatal';
type StorageHealth = {
  readonly configurationStorageHealthy: boolean;
  readonly pluginStorageHealthy: boolean;
};
export type PublicationBlockingEvidence = StorageHealth & {
  readonly ingressBootRecovering: boolean;
  readonly onlineConfiguration: boolean;
  readonly ingressRegistryFresh: boolean;
  readonly admissionMatchesActive: boolean;
  readonly hasPreparedAdmission: boolean;
  readonly hasRetiredAdmissions: boolean;
};
export type PublicationOutcomeDirectives = {
  readonly observeHeldOwner: boolean;
  readonly wakeRecovery: boolean;
  readonly wakePublicationQueue: boolean;
  readonly fatalError: MasterRuntimeError | null;
};
const NO_DIRECTIVES: PublicationOutcomeDirectives = Object.freeze({
  observeHeldOwner: false, wakeRecovery: false, wakePublicationQueue: false, fatalError: null,
});

/** Local control decisions, not an authority for storage, ingress membership, or process exit. */
export class MasterPublicationControlState {
  private reachedMilestone: MasterLifecycleMilestone = 'booting';
  private stopping = false;
  private publicationEligible = false;
  private publicationGate: PublicationGateState = 'open';
  private startupFailure: Error | null = null;
  private pendingHeldOwnerObservation = false;
  private recoveringAdmission = false;
  private orphanExitUnknown = false;
  private occupancyUnconfirmed = false;

  get lifecycle(): MasterLifecycleStage { return this.stopping ? 'stopping' : this.reachedMilestone; }
  get hasStarted(): boolean { return this.reachedMilestone !== 'booting'; }
  get hasReachedReady(): boolean { return this.reachedMilestone === 'ready'; }
  get isReady(): boolean { return this.hasReachedReady && !this.stopping; }
  get isStopping(): boolean { return this.stopping; }
  get isPublicationEligible(): boolean { return this.publicationEligible && !this.stopping; }

  markStarted(): void {
    if (!this.stopping && this.reachedMilestone === 'booting') this.reachedMilestone = 'started';
  }

  markPublicationEligible(): void {
    if (this.stopping) return;
    this.publicationEligible = true;
    if (this.reachedMilestone === 'started') this.reachedMilestone = 'publication_eligible';
  }

  markReady(): boolean {
    if (this.stopping) return false;
    this.reachedMilestone = 'ready';
    const observe = this.pendingHeldOwnerObservation && !this.isPublicationFatal;
    this.pendingHeldOwnerObservation = false;
    return observe;
  }

  revokePublicationEligibility(): void { this.publicationEligible = false; }

  markStopping(): void {
    this.stopping = true;
    this.revokePublicationEligibility();
    this.pendingHeldOwnerObservation = false;
  }

  get gate(): PublicationGateState { return this.publicationGate; }
  get isPublicationBlocked(): boolean { return this.gate !== 'open'; }
  get isPublicationFatal(): boolean { return this.gate === 'fatal'; }
  get startupRecoveryFailure(): Error | null { return this.startupFailure; }

  blockPublication(): void {
    if (this.gate === 'open') this.publicationGate = 'blocked';
  }

  clearPublicationBlock(): boolean {
    if (this.gate === 'blocked' && !this.stopping) this.publicationGate = 'open';
    return this.gate === 'open' && !this.stopping;
  }

  recordStartupRecoveryFailure(error: Error): void { this.startupFailure ??= error; }

  recordFatalPublication(failure: MasterRuntimeError): boolean {
    if (this.isPublicationFatal) return false;
    this.publicationGate = 'fatal';
    this.recordStartupRecoveryFailure(failure);
    return true;
  }

  markDataPlaneFatal(): void {
    this.publicationGate = 'fatal';
    this.setAdmissionRecovering(true);
  }

  requestHeldOwnerObservation(): 'ignore' | 'deferred' | 'wake_now' {
    if (this.stopping || this.isPublicationFatal) return 'ignore';
    if (!this.isReady) {
      this.pendingHeldOwnerObservation = true;
      return 'deferred';
    }
    return 'wake_now';
  }

  get admissionRecovering(): boolean { return this.recoveringAdmission; }
  get orphanCleanupExitUnknown(): boolean { return this.orphanExitUnknown; }
  get candidateOccupancyUnconfirmed(): boolean { return this.occupancyUnconfirmed; }

  setAdmissionRecovering(value: boolean): void { this.recoveringAdmission = value; }
  recordOrphanCleanup(exitUnknown: boolean): void { this.orphanExitUnknown = exitUnknown; }
  recordCandidateOccupancy(unconfirmed: boolean): void {
    this.occupancyUnconfirmed = unconfirmed;
    if (unconfirmed) this.setAdmissionRecovering(true);
  }

  mutationReadiness(evidence: StorageHealth) {
    if (this.stopping) return { ready: false, reason: 'runtime_stopping' } as const;
    if (!evidence.configurationStorageHealthy) return { ready: false, reason: 'config_storage_unhealthy' } as const;
    if (!evidence.pluginStorageHealthy) return { ready: false, reason: 'plugin_storage_unhealthy' } as const;
    return true as const;
  }

  onlinePublicationBlockingReason(evidence: PublicationBlockingEvidence): string | null {
    const readiness = this.mutationReadiness(evidence);
    if (readiness !== true) return readiness.reason;
    if (this.isPublicationBlocked) return 'publication_blocked';
    if (evidence.ingressBootRecovering) return 'ingress_boot_recovering';
    if (!this.isReady) return 'runtime_not_ready';
    if (evidence.onlineConfiguration) {
      if (!evidence.ingressRegistryFresh) return 'ingress_registry_stale';
      if (!evidence.admissionMatchesActive) return 'admission_mismatch';
      if (evidence.hasPreparedAdmission) return 'prepared_admission_pending';
      if (evidence.hasRetiredAdmissions) return 'retired_workers_draining';
    }
    return null;
  }

  isRecoveryReady(evidence: StorageHealth & { readonly ingressRecoveryReady: boolean }): boolean {
    return this.isReady && !this.isPublicationFatal && this.mutationReadiness(evidence) === true && evidence.ingressRecoveryReady;
  }

  isCleanupRecoveryReady(evidence: StorageHealth & { readonly ingressRegistryFresh: boolean }): boolean {
    return this.isReady && this.mutationReadiness(evidence) === true && evidence.ingressRegistryFresh;
  }

  applyPublicationOutcome(outcome: MasterPublicationOutcome | null, input: {
    readonly source: 'publication' | 'prepared' | 'recovery' | 'readiness';
    readonly hasActiveOwner: boolean;
    readonly ingressBootRecovering: boolean;
    readonly allowQueueWake: boolean;
  }): PublicationOutcomeDirectives {
    if (outcome === null || this.isPublicationFatal) return NO_DIRECTIVES;
    if (outcome.kind === 'outcome_unknown') {
      if (input.source === 'publication' || input.source === 'prepared') this.blockPublication();
      if (outcome.fatal && input.source === 'prepared') {
        const failure = new MasterRuntimeError('publication_failed', 'prepared configuration publication failed', outcome);
        return this.recordFatalPublication(failure) ? { ...NO_DIRECTIVES, fatalError: failure } : NO_DIRECTIVES;
      }
      const observe = !outcome.fatal && (input.source === 'prepared'
        || (input.hasActiveOwner && outcome.code === 'control_recovering'));
      return observe && this.requestHeldOwnerObservation() === 'wake_now'
        ? { ...NO_DIRECTIVES, observeHeldOwner: true } : NO_DIRECTIVES;
    }
    if (input.source !== 'recovery' && outcome.kind === 'degraded') {
      if (outcome.recovery_disposition === 'fatal') {
        const failure = new MasterRuntimeError('publication_failed', 'configuration recovery finalization was fatal', outcome);
        return this.recordFatalPublication(failure) ? { ...NO_DIRECTIVES, fatalError: failure } : NO_DIRECTIVES;
      }
      if (outcome.recovery_disposition === 'retryable' && !this.stopping && !input.ingressBootRecovering) {
        return { ...NO_DIRECTIVES, wakeRecovery: true };
      }
    }
    if (input.source === 'recovery' && this.clearPublicationBlock() && input.allowQueueWake) {
      return { ...NO_DIRECTIVES, wakePublicationQueue: true };
    }
    return NO_DIRECTIVES;
  }
}
