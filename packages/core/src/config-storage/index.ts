export { parseNormalizeCompileAggregate } from './aggregate';
export { ConfigRepository } from './config-repository';
export { AsyncConfigRepository } from './async-config-repository';
export type { AsyncConfigRepositoryOptions } from './async-config-repository';
export { ConfigurationStorageResultUnknownError } from './storage-protocol';
export { withConsistentRead } from './consistent-read';
export { canonicalJson, canonicalJsonEquals, ConfigurationHashError, hashConfigurationContent, hashConfigurationRequest } from './content-hash';
export { parseNormalizeCompile } from './compiler';
export {
  assertCompatibleScopedPluginBindings, findInvalidScopedPluginBindings, formatInvalidScopedPluginBindings,
  type InvalidScopedPluginBinding,
} from './plugin-binding-preflight';
export type { ConfigurationCompileOptions } from './plugin-schema';
export type {
  ActiveConfigurationPublication,
  CommitConfigurationCommandV1,
  CommitConfigurationResult,
  ConfigurationOperation,
  ConfigurationOperationState,
  ConfigurationOperationWorker,
  ConfigurationRecovery,
  ConfigurationRecoveryReasonCode,
  ConfigurationRecoveryState,
  ConfigurationRecoveryTrigger,
  ConfigRepositoryOptions,
  BeginWorkerAttemptCommand,
  BeginWorkerAttemptResult,
  FinalizePublicationOutcome,
  RepositorySnapshot,
  ManagementProtection,
  ControlProjection,
  PublicationCandidateAllocation,
  PublicationCandidateExitEvidence,
  PublicationPrepareDecision,
  ServingSnapshotKey,
  WorkerAttemptReason,
  WorkerPublicationResult,
} from './repository-types';
export { ConfigRepositoryError } from './repository-types';
export { RECOVERY_MAX_ATTEMPTS } from './recovery-store';
export {
  compileRuntimeConfigSnapshot,
  RuntimeConfigCompileError,
} from './runtime-config';
export type {
  RuntimeConfigCompileErrorCode,
  RuntimeConfigSnapshot,
} from './runtime-config';
export { validateSnapshotWithPlugins } from './snapshot-validation';
export type {
  ConfigurationError,
  ConfigurationErrorCode,
  ConfigurationResult,
} from './validation';

export { CONFIG_MIGRATIONS } from './migrations';

export type {
  UnsettledWorkerLaunch,
  WorkerLaunch,
  WorkerLaunchAllocation,
  WorkerLaunchAllocationFacts,
  WorkerLaunchExitEvidence,
  WorkerLaunchIdentity,
} from './worker-launch-store';
export type { PublicationRetirement, PublicationRetirementMember, RetirementCleanupState, RetirementExitState, RetirementStopReason } from './retirement-store';
export type { RuntimeRecoveryBudget, RuntimeRecoverySample, RuntimeRecoveryStartupGate } from './runtime-recovery-budget';

export type { PublicationServingMember, PublicationServingSet } from './retirement-store';
export type {
  InPlacePublicationRecord,
  InPlacePublicationState,
  InPlacePublicationWorkerProof,
  CreateInPlacePublicationInput,
} from './in-place-publication-store';
export type {
  PreparedConfigurationPublication,
  PreparedInPlaceConfigurationPublication,
  PreparedReplacementConfigurationPublication,
} from './config-repository';
