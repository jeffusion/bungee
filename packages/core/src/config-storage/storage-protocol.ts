import type { ConfigRepository } from './config-repository';
import { ConfigRepositoryError, type ConfigRepositoryErrorCode, type ConfigurationRecovery } from './repository-types';

/** Every callable storage endpoint is named here; no arbitrary property dispatch. */
export const STORAGE_METHODS = [
  'getRuntimeEpoch', 'bindIngressLock', 'assertIngressLockForStartup', 'recoverInterruptedPublication',
  'getMenuLayout', 'putMenuLayout',
  'getPublicationRetirementRetry','requestPublicationRetirementRetry',
  'freezePublicationRetirementDrainStart',
  'getControlProjection', 'setManagementProviderOffline', 'commitPrepared', 'applyPendingRequestLogsDefault', 'appendServingSnapshot', 'getServingSnapshot', 'claimController',
  'getActivePublication', 'claimPublicationTarget', 'requestPublicationCancellation', 'enterPublicationPrepare',
  'recordPublicationCandidateExit', 'confirmPublicationCandidateExited', 'getOutstandingPublicationCandidates',
  'registerWorkerLaunch', 'fenceWorkerLaunchNotStarted', 'recordWorkerLaunchAdmitted', 'recordWorkerLaunchExit',
  'recordWorkerLaunchCapacityReclaimed',
  'getWorkerLaunch', 'getWorkerLaunchAllocationFacts', 'getUnsettledWorkerLaunches', 'getWorkerLaunchInventory',
  'getOperation', 'getOperationState', 'getCurrentOperationState',
  'getRecovery', 'getCurrentRecovery', 'getPublicationRecoveryBarrier', 'getLatestRecovery', 'createManualRecovery',
  'claimRecoveryAttempt', 'scheduleRecoveryRetry', 'succeedRecovery', 'stopRecovery', 'requeueRecovery',
  'beginPublication', 'beginWorkerAttempt', 'beginDrainingRecovery', 'recordWorkerResult',
  'finalizePublication', 'markDraining', 'verify', 'getPublicationServingSet', 'freezePublicationServingSet', 'confirmPublicationServingMemberExit',
  'getRetirementDescriptorCleanupState', 'getRetiredWorkerInstanceIds', 'getPublicationRetirement', 'freezePublicationRetirement', 'recordPublicationRetirementEvidence', 'stopPublicationRetirement', 'retryPublicationRetirement', 'markPublicationRetirementReleased', 'getRuntimeRecoveryBudget', 'consumeRuntimeRecoveryRestartTicket', 'getRuntimeRecoveryStartupGate', 'observeRuntimeRecoveryHealth',
  'getInPlacePublication', 'getActiveInPlacePublication', 'markInPlacePublicationCutoverConfirmed', 'markInPlacePublicationSealed', 'markInPlacePublicationReleased', 'markInPlacePublicationAborted',
] as const satisfies readonly (keyof ConfigRepository)[];

export type StorageMethod = typeof STORAGE_METHODS[number];
export type StorageParameters<M extends StorageMethod> = Parameters<ConfigRepository[M]>;
export type StorageResult<M extends StorageMethod> = ReturnType<ConfigRepository[M]>;
export const READ_METHODS: ReadonlySet<StorageMethod> = new Set([
  'getRuntimeEpoch', 'assertIngressLockForStartup',
  'getControlProjection', 'getMenuLayout', 'getPublicationRetirementRetry',
  'getPublicationServingSet', 'getServingSnapshot', 'getActivePublication',
  'getOutstandingPublicationCandidates', 'getWorkerLaunch', 'getWorkerLaunchAllocationFacts', 'getUnsettledWorkerLaunches', 'getWorkerLaunchInventory',
  'getOperation', 'getOperationState',
  'getCurrentOperationState', 'getRecovery', 'getCurrentRecovery', 'getPublicationRecoveryBarrier', 'getLatestRecovery', 'verify',
  'getRetirementDescriptorCleanupState', 'getRetiredWorkerInstanceIds', 'getPublicationRetirement', 'getRuntimeRecoveryBudget', 'getRuntimeRecoveryStartupGate',
  'getInPlacePublication', 'getActiveInPlacePublication',
]);

export type StorageRequest =
  | { readonly id: number; readonly method: 'open'; readonly args: readonly [string, { readonly offline: boolean; readonly managementProviders: readonly string[]; readonly availablePlugins?: readonly string[] }] }
  | { readonly id: number; readonly method: 'close'; readonly args: readonly [] }
  | { readonly id: number; readonly method: 'probe'; readonly args: readonly [] }
  | { [M in StorageMethod]: { readonly id: number; readonly method: M; readonly args: StorageParameters<M> } }[StorageMethod];

export type StorageError = {
  readonly code: ConfigRepositoryErrorCode;
  readonly message: string;
  readonly recovery?: ConfigurationRecovery;
};
export type StorageResponse =
  | { readonly id: number; readonly ok: true; readonly result: unknown }
  | { readonly id: number; readonly ok: false; readonly error: StorageError };

/** Never send SQL text, stack traces, filesystem paths or arbitrary cause objects. */
export function safeStorageError(error: unknown): StorageError {
  const code = error instanceof ConfigRepositoryError ? error.code : 'repository_failure';
  return { code, message: `configuration storage failed (${code})`,
    ...(error instanceof ConfigRepositoryError && error.recovery ? { recovery: error.recovery } : {}) };
}

export class ConfigurationStorageResultUnknownError extends ConfigRepositoryError {
  constructor(readonly method: StorageMethod, readonly mutationId?: string) {
    super('result_unknown', 'configuration storage write result is unknown; query the original mutation ID before retrying');
  }
}
