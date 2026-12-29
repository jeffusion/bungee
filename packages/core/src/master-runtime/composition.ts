import { declaredDispatchTargets } from '../gateway/dispatch-targets';
import {requestServiceDeclared, RequestRouteProtections} from '../plugin-control/request-service-authority';
import type { UpdateController } from '../updates/controller';
import type { ConfirmedLogOwnerEnd } from '../gateway/request-log-contracts';
import { PluginJournalRecovery } from './plugin-journal-recovery';
import { KERNEL_CLOCK_DOMAIN, kernelMonotonicNowNs, readKernelDeadlineClockId } from './kernel-monotonic-clock';
import {ComponentRecoveryStopped, type ComponentRecovery} from './component-recovery';
import { hasWholeInstanceSupervisor } from './kernel-exit-timer';
import { parseProcessLifetimeHeldAck, type HeldProcessLifetimeGuardFacts } from '../supervision/process-lifetime-guard';
import { deriveSupervisionProcessKey } from '../supervision/protocol';
import {DEFAULT_WEBSOCKET_MAX_CONNECTIONS, DEFAULT_WEBSOCKET_MAX_MESSAGE_BYTES, resolvePublicationPolicy, type DaemonMetadataV1, type DaemonRuntimeStatus, type PluginConfigUpdatePolicy, type Sha256Digest} from '@jeffusion/bungee-types';
import type { AsyncConfigRepository, AsyncConfigRepositoryOptions } from '../config-storage/async-config-repository';
import { PluginStateClient, type PluginStateOpenOptions } from '../plugin-state/client';
import { PLUGIN_STORAGE_OPERATIONS, type PluginStorageOperation } from '../plugin-state/storage-rpc';
import { createSignedWorkerRpcServer, PLUGIN_STORAGE_RPC_PATH } from '../data-admission/rpc';
import { resolveStorageWorkerUrls } from './process-options';
import { PluginDependencyGraph } from '../plugin-dependencies';
import { createRuntimeEligibleConfig, collectDeclaredPluginConfigs } from '../plugin-runtime-config';
import { resolveReachableEndpoints } from '../utils/endpoint-resolver';
import { normalizePluginConfig } from '../utils/plugin-helpers';
import { AsyncLocalStorage } from 'node:async_hooks';
import { type PluginDurableState } from '../plugin-durable-state';
import { ManagementAuthentication, parseManagementOrigin, validateManagementTransition } from './management-auth';
import { managementRequestSource, parseTrustedManagementProxies } from '../management-listener/request-source';
import { parseAdmissionTarget, type WorkerStateRpcCall } from '../data-admission/rpc';
import type { CandidateDataAdmission, DataAdmissionPublication } from '../data-admission/host';
import { snapshotJsonGraph } from '../config-storage/json-preflight';
import { admissionSetIdentity, type AdmissionSet } from '../ingress/admission-set';
import { DEFAULT_INGRESS_SUPERVISION_BODY_BYTES } from '../ingress/supervision-http';
import { randomUUID, createHash } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { constants as fsConstants } from 'node:fs';
import { lstat, mkdir, open, opendir, readFile, stat } from 'node:fs/promises';
import { logger } from '../logger';
import { recordShutdownFailure, shutdownElapsedMs } from './shutdown-diagnostics';
import type {
  ConfigProcessIdentity,
  ConfigPublicationRepository,
  ConfigPublicationWorkerFactory,
  ConfigPublicationWorkerProcess,
  MasterConfigPublicationCoordinatorOptions,
  MasterPublicationOutcome,
  PublicationClock,
  ServingConfigWorker,
  WorkerAdmissionController,
  PreparedWorkerAdmission,
  CreationPermit,
} from '../config-publication';
import {
  isPublicationCancelled,
  throwIfPublicationCancelled,
  type PublicationCancellationSignal,
} from '../config-publication/publication-runner';
import {
  classifyHotSwapEligibility,
  recoverInPlacePublication,
  runInPlacePublication,
  type PublicationScheduler,
} from '../config-publication';
import {
  MasterIngressController,
  MasterIngressControllerError,
  type MasterIngressControllerOptions,
  type MasterIngressRecoveryEvent,
  type MasterIngressRecoveryResult,
  type MasterIngressStartupFailureDisposition,
} from '../ingress/master-controller';
import { assertCompatibleScopedPluginBindings, canonicalJsonEquals, ConfigRepositoryError, compileRuntimeConfigSnapshot, hashConfigurationContent, parseNormalizeCompileAggregate, type CommitConfigurationCommandV1,
  type ActiveConfigurationPublication,
  type CommitConfigurationResult, type ConfigurationOperationState,
  type ConfigRepositoryOptions, type PreparedInPlaceConfigurationPublication, type RepositorySnapshot, type ServingSnapshotKey, type UnsettledWorkerLaunch, type WorkerLaunch as DurableWorkerLaunch,
  } from '../config-storage';
import type { CatalogPathResolver } from '../plugin-manifest-catalog/catalog';
import type { ConfigurationRecovery, ConfigurationRecoveryReasonCode } from '../config-storage/repository-types';
import type { ColdStartResult } from '../config-storage/runtime-cutover';
import type { PublicationServingMember } from '../config-storage/retirement-store';
import type { MasterConfigPublicationCoordinator } from '../config-publication/master-coordinator';
import type { AdmittedWorkerSelector } from '../public-listener';
import type { ManagementListenerOptions } from '../management-listener';
import type { AuthenticatedOrphanCleanupResult, IngressBootWorkerCleanupRequest, IngressBootWorkerCleanupResult, SupervisedAdoptionResult, SupervisedConfigWorkerFactoryOptions, SupervisedWorkerPhysicalSession } from './supervised-worker-factory';
import type {
  MasterProcessOptions,
  WorkerLaunch,
  WorkerLaunchInput,
} from './process-options';
import {
  MasterRuntimeError,
  type MasterRuntimeAdmission,
  type MasterRuntimeCoordinator,
  type MasterRuntimeIngressBootRecoveryGate,
  type MasterRuntimeInstanceLock,
  type MasterRuntimeOptions,
  type MasterRuntimePublicListener,
  type MasterRuntimeRepository,
  type MasterRuntimeWorkerPool,
} from './runtime-contracts';
import type { MasterSignalController, MasterSignalRuntime } from './signal-handlers';
import { createMenuApi } from './menu-api';
import { createConfigControlApi } from './control-api';
import { coldStartSnapshot } from './runtime-status';
import { hasUnreleasedMasterStatsResource, type MasterStatsApi } from './master-stats';
import { logCleanupMethod } from '../api/handlers/logs';
import { createRuntimeUpstreamStream, runtimeUpstreams } from './runtime-upstreams';
import { serializeErrorChain } from './error-chain';
import { PublicationTaskManager, type RecoveryTaskResult } from './publication-task-manager';
import { MasterPublicationControlState } from './publication-control-state';
import { ConfigurationRecoveryRunner, type ConfigurationRecoveryScheduler } from './configuration-recovery';
import { exactExitProof, isExactServingTarget } from './runtime-evidence';
import { classifyControlError, classifyRecoveryError, classifyStartupOutcome } from '../config-publication/recovery-disposition';
import { MasterInstanceLockError, type ControllerClaimCapability } from './instance-lock';
import {
  createPluginControlHost,
  parsePluginSecretsKey,
  type PluginControlHost,
} from '../plugin-control';
import {
  createPluginControlInvocationProjector,
  type PluginControlInvocationProjector,
} from '../plugin-control/master-invocation-projector';
import { PluginServiceHost } from '../plugin-services';
import { ControlPeerBroker, pluginPeerLifecycleIdentity, type PluginPeerKernelFacts } from '../plugin-services/peer-broker';
import { createPluginPeerJournalResolver, type PluginPeerJournalResolver } from '../plugin-services/peer-journal';
import { HostChannelAdapter } from '../plugin-services/channels';
import { createMasterPluginCatalogApi } from './master-plugin-catalog-api';
import { reconcilePluginDependencies } from './reconcile-plugin-dependencies';
import { createMasterUIHandler } from '../ui/server';
import { createDaemonShutdownHandler } from '../daemon-control';
import { CORE_HOST_VERSION } from '../core-version';
import type { DaemonBootstrap } from '../daemon-control/bootstrap';

export type MasterProcessContext = {
  readonly cwd: string;
  readonly moduleDirectory: string;
  readonly executable: string;
  readonly entry: string;
  readonly pid: number;
  readonly accessLogDbPath: string;
};

export interface MasterPluginCatalog {
  readonly hash: Sha256Digest;
  toCompileOptions(): NonNullable<ConfigRepositoryOptions['compileOptions']>;
  records?(): readonly import('../plugin-manifest-catalog/types').PluginManifestRecord[];
  configUpdatePolicies?(): ReadonlyMap<string, PluginConfigUpdatePolicy>;
}

export type MasterProcessRepository = Pick<AsyncConfigRepository,
  'getSnapshot' | 'getManagementProtection' | 'refreshControlProjection' | 'getSupervisionState' | 'close' | 'commit' | 'getActivePublication'
  | 'getOperationState' | 'getCurrentOperationState' | 'getRecovery' | 'getCurrentRecovery'
  | 'appendServingSnapshot' | 'getServingSnapshot' | 'claimControllerWithCapability'
  | 'beginPublication' | 'beginWorkerAttempt' | 'beginDrainingRecovery' | 'markDraining' | 'recordWorkerResult' | 'finalizePublication' | 'createManualRecovery' | 'claimRecoveryAttempt'
  | 'scheduleRecoveryRetry' | 'succeedRecovery' | 'stopRecovery' | 'requeueRecovery'
  | 'getPublicationServingSet' | 'freezePublicationServingSet' | 'confirmPublicationServingMemberExit'
  | 'getPublicationRetirement' | 'freezePublicationRetirement' | 'recordPublicationRetirementEvidence'
  | 'stopPublicationRetirement' | 'retryPublicationRetirement' | 'markPublicationRetirementReleased' | 'getRetiredWorkerInstanceIds'
  | 'getRetirementDescriptorCleanupState' | 'getRuntimeRecoveryBudget' | 'getRuntimeRecoveryStartupGate'
  | 'getPublicationRetirementRetry' | 'requestPublicationRetirementRetry'
  | 'claimPublicationTarget' | 'requestPublicationCancellation' | 'enterPublicationPrepare'
  | 'recordPublicationCandidateExit' | 'confirmPublicationCandidateExited'
  | 'getPublicationRecoveryBarrier'
  | 'getOutstandingPublicationCandidates'
  | 'registerWorkerLaunch' | 'fenceWorkerLaunchNotStarted' | 'recordWorkerLaunchAdmitted'
  | 'recordWorkerLaunchExit' | 'getWorkerLaunch' | 'getWorkerLaunchAllocationFacts'
  | 'recordWorkerLaunchCapacityReclaimed'
  | 'getWorkerLaunchInventory' | 'getUnsettledWorkerLaunches'
  | 'freezePublicationRetirementDrainStart'
  | 'consumeRuntimeRecoveryRestartTicket' | 'observeRuntimeRecoveryHealth'>
  & Partial<Pick<AsyncConfigRepository, 'getMenuLayout' | 'putMenuLayout' | 'applyPendingRequestLogsDefault' | 'getRuntimeEpoch'
    | 'assertIngressLockForStartup' | 'bindIngressLock' | 'recoverInterruptedPublication'
    | 'getInPlacePublication' | 'getActiveInPlacePublication' | 'markInPlacePublicationCutoverConfirmed'
    | 'markInPlacePublicationSealed' | 'markInPlacePublicationReleased' | 'markInPlacePublicationAborted'>>;
export type MasterProcessAdmission = WorkerAdmissionController
  & MasterRuntimeAdmission
  & AdmittedWorkerSelector;
export type MasterProcessWorkerFactory = ConfigPublicationWorkerFactory & MasterRuntimeWorkerPool & {
  readonly snapshot?: () => readonly ConfigPublicationWorkerProcess[];
  readonly lookupExactControlSession?: import('../plugin-control/master-invocation-projector').PluginControlMasterBridgeFactory['lookupExactControlSession'];
  /**
   * Host-private exact physical-session facts for one owned worker identity.
   * Used only by the plugin peer broker to authenticate an inbound upgrade; it
   * is not an authorization grant and performs no I/O.
   */
  readonly lookupPhysicalSession?: (input: ConfigProcessIdentity & { readonly boot_nonce: string }) => SupervisedWorkerPhysicalSession | null;
  readonly subscribeEligibilityChange?: (listener: () => void) => () => void;
  setRateLimitSession(session: import('../config-worker/process-environment').SupervisedWorkerRateLimitSession): void;
  retireForIngressBootChange(request: IngressBootWorkerCleanupRequest): Promise<IngressBootWorkerCleanupResult>;
  discoverAndAdopt(admission: import('../ingress').AdmissionSet, options?: { readonly allowPreparedInPlaceCandidate?: boolean }): Promise<SupervisedAdoptionResult>;
  cleanupAuthenticatedOrphans?(registry: import('../ingress').AdmissionRegistryStatus): Promise<AuthenticatedOrphanCleanupResult>;
  /** Debt-only pass in the serialized queue: settle launch facts, never fork or terminate. */
  settleWorkerLaunchDebt?(registry: import('../ingress').AdmissionRegistryStatus): Promise<import('./supervised-worker-factory').WorkerLaunchDebtSettlement>;
  reclaimExitedWorkerLaunchCapacity?(launch: DurableWorkerLaunch): Promise<boolean>;
  confirmPreviousWorkersExited?(registry: import('../ingress').AdmissionRegistryStatus, replacements: readonly ServingConfigWorker[]): Promise<boolean>;
  recoverRetiredWorkers?(retirement: import('../config-storage/retirement-store').PublicationRetirement): Promise<readonly ServingConfigWorker[]>;
};

export interface MasterProcessRuntime extends MasterSignalRuntime {
  start(): Promise<void>;
  shutdownAfterStartupFailure?(): Promise<void>;
  reportAsynchronousFailure(error: MasterRuntimeError): void;
}

export interface MasterProcessCoordinator extends MasterRuntimeCoordinator {
  publishPrepared?: MasterConfigPublicationCoordinator['publishPrepared'];
  recoverAndPublish: MasterConfigPublicationCoordinator['recoverAndPublish'];
  startCurrent(
    snapshot: RepositorySnapshot,
    existingWorkers?: readonly ServingConfigWorker[],
    retireWorkers?: readonly ServingConfigWorker[],
    signal?: PublicationCancellationSignal,
    recoveryId?: string,
  ): Promise<import('../config-publication').StartupPublicationOutcome>;
  publish(
    active: ActiveConfigurationPublication,
    oldWorkers: readonly ServingConfigWorker[],
    signal?: PublicationCancellationSignal,
    updateSignal?: AbortSignal,
  ): Promise<MasterPublicationOutcome>;
}

export interface MasterProcessDependencies {
  readonly updates?: UpdateController;
  readonly runtimeRecovery?: ComponentRecovery;
  readonly hasWholeInstanceSupervisor?: () => boolean;
  readonly executorLifetimeGuard?: HeldProcessLifetimeGuardFacts | null;
  readonly context: MasterProcessContext;
  readonly clock: PublicationClock;
  readOptions(): MasterProcessOptions;
  acquireInstanceLock(path: string): Promise<MasterRuntimeInstanceLock>;
  migrateAccessDatabase(path: string): Promise<void>;
  createPluginPathResolver(input: {
    readonly moduleDirectory: string;
    readonly cwd: string;
  }): CatalogPathResolver;
  buildPluginCatalog(resolver: CatalogPathResolver): Promise<MasterPluginCatalog>;
  readonly resolveAuthToken: (tokenExpression: string) => unknown;
  openRepository(path: string, options: AsyncConfigRepositoryOptions): Promise<MasterProcessRepository>;
  readonly openPluginState?: (path: string, options: PluginStateOpenOptions) => Promise<PluginStateClient>;
  createAdmission(): MasterProcessAdmission;
  resolveWorkerLaunch(input: WorkerLaunchInput): WorkerLaunch;
  createWorkerFactory(options: SupervisedConfigWorkerFactoryOptions): MasterProcessWorkerFactory;
  createMasterGeneration(): string;
  createCoordinator(options: MasterConfigPublicationCoordinatorOptions): MasterProcessCoordinator;
  createManagementListener(options: ManagementListenerOptions): MasterRuntimePublicListener;
  readonly createMasterStats?: (path: string) => MasterStatsApi | Promise<MasterStatsApi>;
  readonly createControllerClaim?: (
    configLock: MasterRuntimeInstanceLock,
    accessLock: MasterRuntimeInstanceLock,
  ) => ControllerClaimCapability;
  createRuntime(options: MasterRuntimeOptions): MasterProcessRuntime;
  readonly createIngressController?: (options: MasterIngressControllerOptions) => MasterIngressController;
  readonly deriveTransportSecret?: (rootKey: Uint8Array, instanceId: string) => string;
  readonly configurationRecoveryScheduler?: ConfigurationRecoveryScheduler;
  readonly runtimeHealthSampling?: {
    readonly now: () => number;
    readonly subscribe: (intervalMs: number, sample: () => void) => () => void;
  };
  installSignalHandlers(runtime: MasterSignalRuntime): MasterSignalController;
}

export interface MasterProcessHandle {
  shutdownForUpdate?(): Promise<void>;
  updateReadiness?(): { management: boolean; data: boolean };
  readonly runtime: MasterProcessRuntime;
  readonly dataPort?: number | null;
  readonly managementPort?: number | null;
  readonly masterControlPort?: number | null;
  readonly ingressControlPort?: number;
  shutdown(): Promise<void>;
  removeSignalHandlers(): void;
}

type ConstructionResources = {
  locks: MasterRuntimeInstanceLock[];
  repository: MasterProcessRepository | null;
  pluginState: PluginStateClient | null;
  admission: MasterProcessAdmission | null;
  workerFactory: MasterProcessWorkerFactory | null;
  listener: MasterRuntimePublicListener | null;
  controlListener: MasterRuntimePublicListener | null;
  pluginControl: PluginControlHost | null;
  pluginControlBridge: PluginControlInvocationProjector | null;
  pluginControlSubscriptions: (() => void) | null;
  pluginPeer: ControlPeerBroker | null;
  pluginPeerJournal: PluginPeerJournalResolver | null;
  stopBackgroundTasks: (() => Promise<void>) | null;
  stats: MasterStatsApi | null;
  closeRequestLogOwners: (() => Promise<void>) | null;
  statsResourceUnreleased: boolean;
  storageResourceUnreleased: boolean;
  ingressController: MasterIngressController | null;
};

const DATA_PLANE_OUTAGE_GRACE_MS = 30_000;
const DATA_PLANE_RETRY_INTERVAL_MS = 30_000;
const MAX_DATA_PLANE_REPAIR_ATTEMPTS = 2;

const NO_INGRESS_STARTUP_FAILURE_DISPOSITION: MasterIngressStartupFailureDisposition = Object.freeze({
  kind: 'preserved',
  origin: null,
  evidence: Object.freeze({
    registry: null,
    statusRefreshed: false,
    pendingAdmission: false,
    uncertainAdmission: false,
    pendingRetiredRelease: false,
    reason: 'unowned',
  }),
});

function cleanupWorkersAfterStartupFailure(
  factory: MasterProcessWorkerFactory,
  disposition: MasterIngressStartupFailureDisposition | undefined,
): Promise<void> {
  if (disposition === undefined || disposition.kind === 'shutdown_safe_empty') {
    // No durable ingress owner accepted the workers: the master must shut them down
    // itself and only settle on exact per-PID exit proof.
    const expectedPids = factory.pids();
    return factory.shutdownAll().then((results) => {
      if (!exactExitProof(expectedPids, results)) {
        throw new MasterRuntimeError(
          'worker_exit_unconfirmed',
          disposition === undefined
            ? 'startup workers did not produce exact exit proof'
            : 'safe-empty startup workers did not produce exact exit proof',
          { expectedPids },
        );
      }
    });
  }
  // A durable ingress owner (preserved disposition) keeps the workers alive: control is
  // handed off through descriptors only. Disconnecting never fabricates exit proof.
  factory.disconnectAll();
  return Promise.resolve();
}

function activeControlNames(
  snapshot: ReturnType<MasterProcessRepository['getSnapshot']>,
  catalog: MasterPluginCatalog,
): readonly string[] {
  const declared = new Set((catalog.records?.() ?? [])
    .filter(({ manifest }) => manifest.control !== undefined)
    .map(({ name }) => name));
  return snapshot.aggregate.plugin_activations
    .map(({ plugin_name }) => plugin_name)
    .filter((name) => declared.has(name));
}

/**
 * The in-place ledger surface of a repository, or `null` when the storage cannot record one.
 * Without it no in-place publication can exist and every candidate is published by replacement.
 * The original instance is returned so its methods keep their receiver.
 */
type MasterInPlaceRepository = MasterProcessRepository & Required<Pick<MasterProcessRepository,
  'getInPlacePublication' | 'getActiveInPlacePublication' | 'markInPlacePublicationCutoverConfirmed'
  | 'markInPlacePublicationSealed' | 'markInPlacePublicationReleased' | 'markInPlacePublicationAborted'>>;

function inPlaceLedgerRepository(repository: MasterProcessRepository): MasterInPlaceRepository | null {
  return typeof repository.getInPlacePublication === 'function'
    && typeof repository.getActiveInPlacePublication === 'function'
    && typeof repository.markInPlacePublicationCutoverConfirmed === 'function'
    && typeof repository.markInPlacePublicationSealed === 'function'
    && typeof repository.markInPlacePublicationReleased === 'function'
    && typeof repository.markInPlacePublicationAborted === 'function'
    ? repository as MasterInPlaceRepository
    : null;
}

async function controlReadinessFailure(
  repository: MasterProcessRepository,
  active: ActiveConfigurationPublication,
  serving: readonly ServingConfigWorker[],
  error: unknown,
  now: number,
  phase: 'publish' | 'recover',
): Promise<MasterPublicationOutcome> {
  logger.error({ error: serializeErrorChain(error), phase, mutationId: active.operation.mutation_id, revision: active.snapshot.revision },
    'Plugin control readiness failed before configuration publication');
  // Started attempts are durable budget. Control readiness must not terminalize
  // (and thereby release) them while their processes may still exist.
  if (active.targets.some(({ attempt_no }) => attempt_no > 0)) {
    return {
      kind: 'degraded', http_status: 202, error_code: 'control_readiness_failed',
      failures: [], operation: active.operation, serving, recovery_disposition: classifyControlError(error),
    };
  }
  const operation = await repository.finalizePublication(
    active.operation.mutation_id,
    { outcome: 'degraded', error_code: 'control_readiness_failed', error_detail: 'plugin control readiness failed',
      recovery_disposition: classifyControlError(error) },
    now,
  );
  return {
    kind: 'degraded', http_status: 202, error_code: 'control_readiness_failed',
    failures: [], operation, serving, recovery_disposition: classifyControlError(error),
  };
}

function currentControlReadinessFailure(value: ConfigurationOperationState | null): ConfigurationOperationState['operation'] | null {
  if (value === null) return null;
  const operation = value.operation;
  return operation.state === 'degraded' && operation.error_code === 'control_readiness_failed'
    ? operation : null;
}

function completeCurrentServing(
  serving: readonly ServingConfigWorker[],
  snapshot: ReturnType<MasterProcessRepository['getSnapshot']>,
  catalog: MasterPluginCatalog,
  workerCount: number,
): boolean {
  return serving.length === workerCount && serving.every((worker) => worker.revision === snapshot.revision
    && worker.content_hash === snapshot.content_hash && worker.plugin_catalog_hash === catalog.hash);
}

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
    ? error.code : undefined;
}

function hasFatalConfigRepositoryCause(error: unknown): boolean | null {
  const pending: unknown[] = [error];
  const seen = new Set<object>();
  let truncated = false;
  while (pending.length > 0 && seen.size < 16) {
    const current = pending.pop();
    if (typeof current !== 'object' || current === null || seen.has(current)) continue;
    seen.add(current);
    if (current instanceof ConfigRepositoryError && classifyRecoveryError(current) === 'fatal') return true;
    if (current instanceof MasterRuntimeError) pending.push(current.evidence);
    if (current instanceof AggregateError) {
      truncated ||= current.errors.length > 16;
      pending.push(...current.errors.slice(0, 16));
    }
    if ('cause' in current) pending.push(current.cause);
  }
  return !truncated && pending.length === 0 ? false : null;
}

function isDataRepairFailure(error: unknown): boolean {
  return error instanceof MasterRuntimeError && error.code === 'repair_failed'
    && hasFatalConfigRepositoryCause(error) === false;
}

function terminalRecoveryCode(code: string | undefined): boolean {
  return code === 'invalid_options' || code === 'target_set_mismatch'
    || code === 'schema_corrupt' || code === 'connection_invariant'
    || code === 'migration_failed' || code === 'serving_snapshot_corrupt';
}

function recoveryError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

function startupFailureDispositionEvidence(
  disposition: MasterIngressStartupFailureDisposition,
): Readonly<Record<string, unknown>> {
  const registry = disposition.evidence.registry;
  return Object.freeze({
    kind: disposition.kind,
    origin: disposition.origin,
    reason: disposition.kind === 'preserved' ? disposition.evidence.reason : 'safe_empty',
    status_refreshed: disposition.evidence.statusRefreshed,
    active_present: registry !== null && registry.active !== null,
    prepared_present: registry !== null && registry.prepared !== null,
  });
}

function recordStartupFailureDisposition(disposition: MasterIngressStartupFailureDisposition): void {
  logger.error(startupFailureDispositionEvidence(disposition), 'Master ingress startup failure disposition');
}

async function bindAttachedIngressLock(
  ingress: MasterIngressController,
  repository: MasterProcessRepository,
  rootKey: Uint8Array,
  instanceId: string,
  lockPath: string,
  clockId: string,
): Promise<boolean> {
  if (repository.bindIngressLock === undefined) return true;
  try {
    const identity = ingress.attachedIngressIdentity();
    if (identity?.role !== 'ingress') throw new Error('ingress_lock_unverified');
    const credential = deriveSupervisionProcessKey(rootKey, instanceId, 'ingress', identity.process_instance_id, identity.boot_nonce);
    const descriptor = await open(`${lockPath}.held`, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
    try {
      const buffer = Buffer.alloc(16_384);
      if (!(await descriptor.stat()).isFile()) throw new Error('ingress_lock_unverified');
      const { bytesRead } = await descriptor.read(buffer);
      if (bytesRead === buffer.length) throw new Error('ingress_lock_unverified');
      const ack = parseProcessLifetimeHeldAck(JSON.parse(buffer.subarray(0, bytesRead).toString('utf8')), credential.process_key);
      if (ack.boot_nonce !== identity.boot_nonce || ack.guard.process_instance_id !== identity.process_instance_id
        || KERNEL_CLOCK_DOMAIN + ack.guard.host_boot_id !== clockId
        || dirname(ack.guard.path) !== resolve(lockPath, '..', 'runtime', 'ingress')) throw new Error('ingress_lock_unverified');
    } finally { await descriptor.close(); }
    const { pid, state } = await ingress.status();
    if (state !== 'attached' || !Number.isSafeInteger(pid) || pid <= 0) throw new Error('ingress_lock_unverified');
    const lock = await lstat(lockPath, { bigint: true });
    if (!lock.isFile()) throw new Error('ingress_lock_unverified');

    // SQLite's exclusive lock covers PENDING_BYTE through the end of its shared range.
    // The signed ACK authenticates the process; fdinfo binds that process to this inode.
    for await (const fd of await opendir(`/proc/${pid}/fd`)) {
      const held = await stat(`/proc/${pid}/fd/${fd.name}`, { bigint: true }).catch(() => null);
      if (held?.dev !== lock.dev || held.ino !== lock.ino) continue;
      const info = await readFile(`/proc/${pid}/fdinfo/${fd.name}`, 'utf8').catch(() => '');
      const claim = /^lock:\s+\d+:\s+POSIX\s+ADVISORY\s+WRITE\s+(\d+)\s+[\da-f]+:[\da-f]+:(\d+)\s+1073741824\s+1073742335$/m.exec(info);
      if (claim?.[1] !== String(pid) || claim[2] !== lock.ino.toString()) continue;
      if (!canonicalJsonEquals(ingress.attachedIngressIdentity(), identity)) throw new Error('ingress_lock_unverified');
      await repository.bindIngressLock(lockPath, { device: lock.dev.toString(), inode: lock.ino.toString() });
      return canonicalJsonEquals(ingress.attachedIngressIdentity(), identity);
    }
    throw new Error('ingress_lock_unverified');
  } catch {
    logger.warn({ reason_code: 'ingress_lock_unverified' }, 'Ingress lock binding unavailable');
    return false;
  }
}

async function cleanupConstruction(resources: ConstructionResources): Promise<readonly unknown[]> {
  const errors: unknown[] = [];
  const capture = async (operation: () => void | Promise<void>): Promise<void> => {
    try { await operation(); } catch (error) { errors.push(error); }
  };
  let listenerStopped = true;
  resources.stats?.stopCleanup?.();
  if (resources.listener !== null) {
    resources.listener.stopAccepting?.();
    try { await resources.listener.stop(); }
    catch (error) { listenerStopped = false; errors.push(error); }
  }
  if (resources.controlListener !== null) {
    resources.controlListener.stopAccepting?.();
    try { await resources.controlListener.stop(); }
    catch (error) { listenerStopped = false; errors.push(error); }
  }
  if (resources.stopBackgroundTasks !== null) await capture(() => resources.stopBackgroundTasks?.());
  if (resources.pluginControlSubscriptions !== null) await capture(() => resources.pluginControlSubscriptions?.());
  if (resources.pluginControlBridge !== null) await capture(() => resources.pluginControlBridge?.dispose());
  if (resources.pluginControl !== null) await capture(() => resources.pluginControl?.dispose());
  if (resources.pluginPeer !== null) await capture(() => resources.pluginPeer?.dispose());
  // Ordered close: the control journal belongs to the plugin runtime, so it is
  // released right after it and before the remaining resources.
  if (resources.pluginPeerJournal !== null) await capture(() => resources.pluginPeerJournal?.close());
  let ingressDisposition: MasterIngressStartupFailureDisposition | undefined;
  let ingressDispositionKnown = resources.ingressController === null;
  if (resources.ingressController !== null) {
    await capture(async () => {
      const controller = resources.ingressController!;
      if (typeof controller.cleanupAfterStartupFailure === 'function') {
        ingressDisposition = await controller.cleanupAfterStartupFailure();
        ingressDispositionKnown = true;
        recordStartupFailureDisposition(ingressDisposition);
        return;
      }
      await (controller.disconnect?.() ?? controller.stop(false));
      ingressDispositionKnown = true;
    });
  }
  if ((resources.ingressController === null || ingressDisposition?.kind === 'shutdown_safe_empty') && resources.admission !== null) {
    await capture(() => resources.admission?.clear());
  }
  let exitsConfirmed = resources.workerFactory === null;
  let workersCleaned = true;
  if (resources.workerFactory !== null) {
    try {
      await cleanupWorkersAfterStartupFailure(resources.workerFactory,
        resources.ingressController === null ? NO_INGRESS_STARTUP_FAILURE_DISPOSITION : ingressDisposition);
    }
    catch (error) { workersCleaned = false; errors.push(error); }
    exitsConfirmed = true;
  }
  if (resources.closeRequestLogOwners !== null) await capture(resources.closeRequestLogOwners);
  let statsClosed = !resources.statsResourceUnreleased;
  if (resources.stats !== null) {
    try { await resources.stats.close(); }
    catch (error) { statsClosed = false; errors.push(error); }
  }
  let storageClosed = !resources.storageResourceUnreleased;
  for (const store of [resources.pluginState, resources.repository]) if (store !== null) {
    try { await store.close(); } catch (error) { storageClosed = false; errors.push(error); }
  }
  if (storageClosed && exitsConfirmed && workersCleaned && statsClosed && listenerStopped && ingressDispositionKnown) {
    for (const lock of [...resources.locks].reverse()) await capture(() => lock.release());
  }
  if (resources.locks.length > 0 && (!storageClosed || !exitsConfirmed || !workersCleaned || !statsClosed || !listenerStopped || !ingressDispositionKnown)) {
    errors.push(new MasterRuntimeError(
      'cleanup_failed',
      !storageClosed ? 'master storage did not close; instance lock retained'
        : !statsClosed ? 'master stats did not close; instance lock retained'
        : !listenerStopped ? 'management listener did not stop; instance lock retained'
          : !workersCleaned ? 'startup worker cleanup did not complete; instance lock retained'
          : !ingressDispositionKnown ? 'startup ingress disposition was not reported; instance lock retained'
          : 'worker exits were not confirmed; instance lock retained',
    ));
  }
  return errors;
}

/** A durable fail-closed guard survives absent artifacts and failed read capabilities. */
export class DurableRouteProtections {
  readonly routes = new Map<string, readonly string[]>();
  constructor(private readonly state?: PluginDurableState) {}
  async initialize(): Promise<void> {
    for (const record of await this.state?.list() ?? []) {
      if (record.value === null) continue;
      const value = record.value as {plugin?:unknown;routeIds?:unknown};
      if (typeof value.plugin !== 'string' || value.plugin !== record.key || !Array.isArray(value.routeIds)
        || value.routeIds.some(id => typeof id !== 'string' || !id || id.length > 256)) throw new Error('route_protection_state_corrupt');
      if (value.routeIds.length) this.routes.set(value.plugin,value.routeIds);
    }
  }
  async read(names: readonly string[], host: Pick<PluginControlHost,'readAdmissionRequirements'>): Promise<Map<string, readonly string[]>> {
    const requirements = new Map<string, readonly string[]>();
    for (const name of names) {
      let routeIds: readonly string[];
      try { routeIds = await host.readAdmissionRequirements(name); }
      catch (error) {
        if (errorCode(error) !== 'not_declared') logger.warn({plugin:name,error:serializeErrorChain(error)},'Persisted route protections retained');
        continue;
      }
      if (!Array.isArray(routeIds) || routeIds.some(id => typeof id !== 'string' || !id || id.length > 256)) throw new Error('invalid_route_protection');
      requirements.set(name, routeIds);
    }
    return requirements;
  }
  async refresh(names: readonly string[], host: Pick<PluginControlHost,'readAdmissionRequirements'>): Promise<void> {
    for (const [name, routeIds] of await this.read(names, host)) {
      const previous = await this.state?.get(name), value = {plugin:name,routeIds:[...routeIds]};
      if (this.state && !canonicalJsonEquals(previous?.value, value)) await this.state.transact([{key:name,expectedVersion:previous?.version ?? 0,value}]);
      if (routeIds.length) this.routes.set(name,[...routeIds]); else this.routes.delete(name);
    }
  }
  requirements(): NonNullable<DataAdmissionPublication['routeRequirements']> {
    return [...this.routes].map(([plugin,routeIds]) => ({plugin,routeIds}));
  }
}

export async function startMasterComposition(
  dependencies: MasterProcessDependencies,
  daemonBootstrap: DaemonBootstrap | null = null,
): Promise<MasterProcessHandle> {
  const controlState = new MasterPublicationControlState();
  const resources: ConstructionResources = {
    locks: [], repository: null, pluginState: null, admission: null, workerFactory: null, listener: null, controlListener: null,
    pluginControl: null, pluginControlBridge: null, pluginControlSubscriptions: null, pluginPeer: null, pluginPeerJournal: null, stopBackgroundTasks: null, stats: null,
    closeRequestLogOwners: null,
    statsResourceUnreleased: false,
    storageResourceUnreleased: false,
    ingressController: null,
  };
  let runtime: MasterProcessRuntime | null = null;
  let runtimeLifecycle: MasterProcessRuntime | null = null;
  let shutdownCoordinatorPromise: Promise<void> | null = null;
  let daemonMetadata: DaemonMetadataV1 | null = daemonBootstrap?.metadata ?? null;
  let handlerReady = false;
  let diskPublished = false;
  let shutdownRequested = false;
  let updateReadiness = (): DaemonRuntimeStatus['health'] => ({ live: true, management: false, data: false, degraded: true });
  let daemonArmPromise: Promise<void> | null = null;
  let controlApi: ReturnType<typeof createConfigControlApi> | null = null;
  let masterUIHandler: ((request: Request) => Promise<Response | null>) | null = null;
  let daemonControl: ReturnType<typeof createDaemonShutdownHandler> | null = null;
  let configurationStorageHealthy = true;
  let pluginStorageHealthy = true;
  let configLockAcquired = false;
  let recoveryCompileOptions: import('../config-storage/plugin-schema').ConfigurationCompileOptions | undefined;
  let recoveryFlight: Promise<void> | null = null;
  let shutdownForRecovery = async () => {
    const errors = await cleanupConstruction(resources);
    if (errors.length) throw new AggregateError(errors,'component recovery cleanup is unconfirmed');
  };
  let freezeForRecovery = () => {};
  const openTemporaryRecoveryRepository = async (recovery: ComponentRecovery): Promise<MasterProcessRepository | null> => {
    const configPath = dependencies.readOptions().configDbPath;
    for (const delayMs of [0, 1_000, 2_000]) {
      if (!recovery.canRestart()) return null;
      if (delayMs > 0) await new Promise(resolve => setTimeout(resolve, delayMs));
      if (!recovery.canRestart()) return null;
      try {
        return await dependencies.openRepository(configPath,
          recoveryCompileOptions === undefined ? {} : { compileOptions: recoveryCompileOptions });
      } catch (error) {
        logger.warn({ error: serializeErrorChain(error) }, 'Temporary configuration storage open for recovery failed');
        if (error instanceof ConfigRepositoryError && error.code === 'schema_corrupt') return null;
      }
    }
    return null;
  };
  const requestComponentRecovery = (reason: string): Promise<void> => {
    const recovery = dependencies.runtimeRecovery;
    if (recovery === undefined) return Promise.resolve();
    if (recoveryFlight !== null) return recoveryFlight;
    freezeForRecovery();
    const repository = resources.repository;
    let policy=resolvePublicationPolicy(undefined);
    try {if(repository!==null) policy=resolvePublicationPolicy(repository.getSnapshot().aggregate.logical_configuration.publication);} catch { /* Use default publication policy when the in-memory snapshot is unavailable. */ }
    const defaultDeadline = kernelMonotonicNowNs() + BigInt(policy.drain_timeout_ms + policy.worker_exit_timeout_ms) * 1_000_000n;
    recoveryFlight = (async () => {
      let temporaryRepository: MasterProcessRepository | null = null;
      const closeTemporaryRepository = async (): Promise<void> => {
        const temp = temporaryRepository;
        if (temp === null) return;
        temporaryRepository = null;
        try { await temp.close(); }
        catch (error) { logger.warn({ error: serializeErrorChain(error) }, 'Temporary recovery configuration storage close failed'); }
      };
      let recoveryRepository: MasterProcessRepository | null = configurationStorageHealthy ? repository : null;
      if (recoveryRepository === null && configLockAcquired && recovery.canRestart()) {
        temporaryRepository = await openTemporaryRecoveryRepository(recovery);
        recoveryRepository = temporaryRepository;
      }
      let deadline = defaultDeadline;
      if (recoveryRepository !== null) {
        try {
          const active = await recoveryRepository.getActivePublication();
          const retirement = active === null ? null : await recoveryRepository.getPublicationRetirement(active.operation.mutation_id);
          for (const member of retirement?.members ?? []) {
            const evidence = retirement!.evidence.find(item => item.member_id === member.identity.worker_instance_id);
            if (evidence?.exit_state === 'confirmed') continue;
            const boot = evidence?.exit_boot_id ?? member.deadline_boot_id;
            if (boot !== recovery.bootId) { await closeTemporaryRepository(); recovery.stop('clock_domain_unknown'); return; }
            const start=evidence?.start_deadline_ns??member.start_deadline_ns;
            const candidate = evidence?.exit_deadline_ns ? BigInt(evidence.exit_deadline_ns)
              : start!==null ? BigInt(start) + BigInt(policy.drain_timeout_ms + policy.worker_exit_timeout_ms) * 1_000_000n : defaultDeadline;
            if (candidate > deadline) deadline = candidate;
          }
        } catch { await closeTemporaryRepository(); recovery.stop('restart_budget_unavailable'); return; }
      }
      const ticketRepository: import('./component-recovery').ComponentRecoveryRepository | null = recoveryRepository === null
        ? null
        : temporaryRepository === null
          ? recoveryRepository
          : {
            getRuntimeRecoveryStartupGate: (...args) => recoveryRepository!.getRuntimeRecoveryStartupGate(...args),
            observeRuntimeRecoveryHealth: (...args) => recoveryRepository!.observeRuntimeRecoveryHealth(...args),
            consumeRuntimeRecoveryRestartTicket: async (...args) => {
              try { return await recoveryRepository!.consumeRuntimeRecoveryRestartTicket(...args); }
              finally { await closeTemporaryRepository(); }
            },
          };
      try {
        await recovery.fail(reason, ticketRepository, shutdownForRecovery, deadline);
      } finally {
        await closeTemporaryRepository();
      }
    })();
    return recoveryFlight;
  };
  const configurationStorageFailed = () => {
    configurationStorageHealthy = false; resources.storageResourceUnreleased = true;
    void requestComponentRecovery('config_storage').catch(error => logger.error({error:serializeErrorChain(error)},'Configuration storage recovery stopped'));
  };
  try {
    const options = dependencies.readOptions();
    const runtimeClockId = await readKernelDeadlineClockId();
    const configLock = await dependencies.acquireInstanceLock(options.configDbLockPath);
    resources.locks.push(configLock);
    configLockAcquired = true;
    const accessLock = await dependencies.acquireInstanceLock(`${dependencies.context.accessLogDbPath}.lock`);
    resources.locks.push(accessLock);
    const pluginStatePath = resolve(options.configDbPath, '..', 'plugin-state.db');
    const ingressInstanceLockPath = options.ingressInstanceLockPath ?? `${options.configDbPath}.ingress.instance.lock`;
    const wholeInstanceSupervised = dependencies.createIngressController !== undefined && daemonBootstrap === null
      && (dependencies.hasWholeInstanceSupervisor ?? hasWholeInstanceSupervisor)();
    const migrateAccess = async () => {
      try { await dependencies.migrateAccessDatabase(dependencies.context.accessLogDbPath); }
      catch (error) { resources.statsResourceUnreleased = hasUnreleasedMasterStatsResource(error); throw error; }
    };
    let supervisionState: import('../supervision/state-repository').SupervisionState | null = null;
    let interruptedAtStartup: ActiveConfigurationPublication | null = null;
    let coldStart: ColdStartResult | null = null;
    let pluginStateLock: MasterRuntimeInstanceLock | null = null;
    if (dependencies.createIngressController !== undefined) {
      const bootstrap = await dependencies.openRepository(options.configDbPath, { onWorkerFailure: configurationStorageFailed });
      resources.repository = bootstrap;
      try { await bootstrap.assertIngressLockForStartup?.(ingressInstanceLockPath); }
      catch (error) {
        if (!(error instanceof ConfigRepositoryError) || error.code !== 'invalid_operation') throw error;
        const reason = 'ingress_lock_mismatch';
        logger.warn({ reason_code: reason }, 'Master startup blocked by ingress lock binding');
        dependencies.runtimeRecovery?.stop(reason);
        throw new ComponentRecoveryStopped(reason);
      }
      await dependencies.runtimeRecovery?.startup(bootstrap, wholeInstanceSupervised ? ingressInstanceLockPath : undefined);
      await migrateAccess();
      const createClaim = dependencies.createControllerClaim;
      if (createClaim === undefined || bootstrap.claimControllerWithCapability === undefined) {
        throw new MasterRuntimeError('startup_incomplete', 'supervision claim is unavailable');
      }
      supervisionState = await bootstrap.claimControllerWithCapability(
        createClaim(configLock, accessLock), randomUUID(), dependencies.clock.now(),
      );
      if (dependencies.runtimeRecovery?.state === 'healthy' && wholeInstanceSupervised
        && process.env.BUNGEE_UPDATE_TOKEN === undefined && bootstrap.recoverInterruptedPublication !== undefined) {
        const active = await bootstrap.getActivePublication();
        if (active?.operation.state === 'draining' ||
            (active?.operation.state === 'publishing' && active.operation.prepare_started)) {
          interruptedAtStartup = active;
        }
      }
      if (interruptedAtStartup === null) {
        await bootstrap.close();
        resources.repository = null;
      }
    } else await migrateAccess();
    const resolver = dependencies.createPluginPathResolver({
      moduleDirectory: dependencies.context.moduleDirectory,
      cwd: dependencies.context.cwd,
    });
    const catalog = await dependencies.buildPluginCatalog(resolver);
    const compileOptions = catalog.toCompileOptions();
    if (interruptedAtStartup !== null) {
      // The inspection repository has no catalog reconciliation authority. Preserve
      // the persisted provider before opening a repository that can prune artifacts.
      const bootstrap = resources.repository!;
      const selectedProvider = bootstrap.getManagementProtection().selectedProvider;
      if (selectedProvider !== null && (!compileOptions.managementProviders?.has(selectedProvider)
        || compileOptions.availablePlugins?.has(selectedProvider) === false)) {
        logger.warn({ status: 'blocked', reason_code: 'protected_management_provider_unavailable',
          revision: bootstrap.getSnapshot().revision }, 'Cold-start publication recovery');
        dependencies.runtimeRecovery!.stop('protected_management_provider_unavailable');
        throw new ComponentRecoveryStopped('protected_management_provider_unavailable');
      }
      pluginStateLock = await dependencies.acquireInstanceLock(`${pluginStatePath}.lock`);
      resources.locks.push(pluginStateLock);
      let ingressLock: MasterRuntimeInstanceLock | null = null;
      try { ingressLock = await dependencies.acquireInstanceLock(ingressInstanceLockPath); }
      catch (error) {
        if (!(error instanceof MasterInstanceLockError) || error.code !== 'held') throw error;
        coldStart = { status: 'skipped', reason_code: 'ingress_instance_held',
          revision: bootstrap.getSnapshot().revision, runtime_epoch: await bootstrap.getRuntimeEpoch?.() ?? 0,
          worker_count: interruptedAtStartup.operation.target_worker_count };
      }
      if (ingressLock !== null) {
        // An unconfirmed write may still be running. Construction cleanup retains
        // its locks until storage has acknowledged closure.
        resources.locks.push(ingressLock);
        coldStart = await bootstrap.recoverInterruptedPublication!(ingressInstanceLockPath);
      }
      await bootstrap.close();
      resources.repository = null;
      if (ingressLock !== null) {
        await ingressLock.release();
        resources.locks.pop();
      }
      if (coldStart !== null) logger.info(coldStartSnapshot(coldStart)!, 'Cold-start publication recovery');
    }
    recoveryCompileOptions = compileOptions;
    const hasControlPlugins = (catalog.records?.() ?? []).some(({ manifest }) => manifest.control !== undefined);
    const pluginDependencies = compileOptions.pluginDependencies ?? new PluginDependencyGraph((catalog.records?.() ?? []).map(record => record.manifest));
    const runtimePluginMetadata = {
      getAllPluginManifests: () => new Map((catalog.records?.() ?? []).map(record =>
        [record.name, {...record.manifest, mainPath: record.mainPath}])),
      getPluginStateSnapshot: () => undefined,
    };
    resources.repository = await dependencies.openRepository(options.configDbPath, {
      compileOptions,
      onWorkerFailure: configurationStorageFailed,
    });
    if (dependencies.createIngressController === undefined) await dependencies.runtimeRecovery?.startup(resources.repository);
    if (compileOptions.globalPlugins?.size || compileOptions.pluginBindingScopes?.size) {
      assertCompatibleScopedPluginBindings(resources.repository.getSnapshot().aggregate.logical_configuration, compileOptions);
    }
    try {
      resources.stats = await dependencies.createMasterStats?.(dependencies.context.accessLogDbPath) ?? null;
    } catch (error) {
      resources.statsResourceUnreleased = hasUnreleasedMasterStatsResource(error);
      throw error;
    }
    if (resources.stats?.configureLogging !== undefined) {
      const authoritativeSnapshot = resources.repository.getSnapshot();
      resources.stats.configureLogging(authoritativeSnapshot.aggregate.logical_configuration.logging);
    }
    const ownerEndTasks = new Set<Promise<void>>();
    const endRequestLogOwner = (fact: ConfirmedLogOwnerEnd): void => {
      const stats = resources.stats;
      if (!stats?.endRequestLogOwner || ownerEndTasks.size >= 128) {
        logger.warn('Request log owner settlement unavailable');
        return;
      }
      const task = Promise.resolve().then(() => stats.endRequestLogOwner!(fact))
        .catch(error => logger.warn({error:serializeErrorChain(error)}, 'Request log owner settlement failed'));
      ownerEndTasks.add(task);
      void task.finally(() => ownerEndTasks.delete(task));
    };
    let unsubscribeLogOwnerExit = () => {};
    resources.closeRequestLogOwners = async () => {
      unsubscribeLogOwnerExit();
      await Promise.all([...ownerEndTasks]);
    };
    const material = parsePluginSecretsKey(process.env.BUNGEE_PLUGIN_SECRETS_KEY);
    if (dependencies.createIngressController !== undefined && supervisionState === null) {
      throw new MasterRuntimeError('startup_incomplete', 'supervision state was not claimed');
    }
    if (coldStart?.status !== 'blocked' && compileOptions.pluginDependencies
      && await resources.repository.getActivePublication() === null) {
      const managementProviders = new Set((catalog.records?.() ?? []).filter(record => record.manifest.management).map(record => record.name));
      await reconcilePluginDependencies(resources.repository, compileOptions, options.workerCount, dependencies.clock.now(), managementProviders);
    }
    if (pluginStateLock === null) {
      pluginStateLock = await dependencies.acquireInstanceLock(`${pluginStatePath}.lock`);
      resources.locks.push(pluginStateLock);
    }
    resources.pluginState = await (dependencies.openPluginState ?? PluginStateClient.open)(pluginStatePath, {
      material, workerUrl: resolveStorageWorkerUrls(import.meta.url).pluginState,
      onWorkerFailure: error => {
        pluginStorageHealthy = false; resources.storageResourceUnreleased = true;
        logger.error({code:error.code,operationId:error.operationId},'Plugin state component failed');
        void requestComponentRecovery('plugin_state').catch(failure => logger.error({error:serializeErrorChain(failure)},'Plugin state recovery stopped'));
      },
      onDiagnostic: event => logger.debug({...event},'Plugin state request progress'),
    });
    const pluginState = resources.pluginState;
    const secretStores = pluginState.secretStores;
    for (const record of catalog.records?.() ?? []) if (record.controlPath) {
      try { await resources.stats?.registerObservationAdapter?.(record.name,record.controlPath); }
      catch (error) {
        logger.warn({plugin:record.name,error:serializeErrorChain(error)},'Plugin observation capability unavailable');
      }
    }
    const revokeStorage = new WeakMap<import('../plugin.types').PluginStorage, () => void>();
    const storage: import('../plugin-control').PluginStorageFactory = {
      create(namespace) {
        const kv = pluginState.storage.create(namespace);
        const methods = resources.stats?.observationAdapter?.(namespace);
        let revoked = false;
        const adapter = methods ? Object.freeze(Object.fromEntries(Object.entries(methods).map(([method,call]) =>
          [method, (...args:unknown[]) => {if(revoked)throw new Error('observation_capability_revoked');return call(...args);}]))) : undefined;
        const invokeObservation = adapter ? async<T>(operation:string,args:readonly unknown[]):Promise<T> => {
          if(revoked)throw new Error('observation_capability_revoked');
          if(!Object.hasOwn(adapter,operation))throw new Error('observation_capability_unavailable');
          return await adapter[operation]!(...args) as T;
        } : undefined;
        const capability = Object.freeze({...kv,...(adapter ? {metering:adapter as unknown as import('../plugin.types').TokenStatsMeteringStorage,invokeObservation} : {}),uncached:()=>capability});
        revokeStorage.set(capability,()=>{revoked=true;pluginState.storage.revoke(kv);});return capability;
      },
      revoke: value => revokeStorage.get(value)?.(),
    };
    const durableState = pluginState.durable;
    // Only validated snapshots already fetched through storage IPC are consulted
    // by synchronous peer/capability authorization callbacks.
    const admissionSnapshots = new Map<string, RepositorySnapshot>();
    const servingSnapshots = new Map<ConfigPublicationWorkerProcess, RepositorySnapshot>();
    const inflightSnapshots = new Map<RepositorySnapshot, number>();
    let prospectiveSnapshot: RepositorySnapshot | null = null;
    let prospectivePolicy: { readonly input: CandidateDataAdmission; readonly activeVersion: number } | null = null;
    const prospectiveControls = new Set<string>();
    let prospectiveCommitted = false;
    const prospectiveOnly = (name: string): boolean => prospectiveSnapshot !== null
      && prospectiveSnapshot.aggregate.plugin_activations.some(value => value.plugin_name === name)
      && !resources.repository!.getSnapshot().aggregate.plugin_activations.some(value => value.plugin_name === name)
      && ![...servingSnapshots].some(([process, snapshot]) => resources.workerFactory?.owns(process)
        && snapshot.aggregate.plugin_activations.some(value => value.plugin_name === name));
    const retainedIngressSnapshots = new Set<string>();
    const retainIngressSnapshots = (): void => {
      const registry = resources.ingressController?.trustedAdmissionRegistryIfFresh?.();
      if (!registry) return;
      retainedIngressSnapshots.clear();
      for (const admission of [registry.active, registry.prepared, ...registry.retired]) {
        if (admission) retainedIngressSnapshots.add(snapshotKey(admission));
      }
    };
    const snapshotKey = (key: ServingSnapshotKey): string => `${key.revision}:${key.content_hash}:${key.plugin_catalog_hash}`;
    const cachedSnapshot = (key: ServingSnapshotKey): RepositorySnapshot | null => admissionSnapshots.get(snapshotKey(key)) ?? null;
    const prospectiveSnapshotFor = (key: ServingSnapshotKey): RepositorySnapshot | null =>
      prospectiveSnapshot?.revision === key.revision && prospectiveSnapshot.content_hash === key.content_hash
        && key.plugin_catalog_hash === catalog.hash ? prospectiveSnapshot : null;
    const loadSnapshot = async (key: ServingSnapshotKey): Promise<RepositorySnapshot | null> => {
      const found = cachedSnapshot(key) ?? await resources.repository!.getServingSnapshot(key);
      if (found) admissionSnapshots.set(snapshotKey(key), found);
      return found;
    };
    let publishPolicy: () => Promise<boolean> = async () => false;
    const requestRouteProtections = new RequestRouteProtections();
    type RouteRequirements = NonNullable<DataAdmissionPublication['routeRequirements']>;
    let routeProtectionPublication = 0;
    let confirmedRouteRequirements: RouteRequirements | null = null;
    const beginRouteProtectionPublication = () => {
      confirmedRouteRequirements = null;
      return routeProtectionPublication = requestRouteProtections.beginPublication();
    };
    const confirmRouteProtectionPublication = (publication: number, requirements: RouteRequirements | null) => {
      if (requirements === null || publication !== routeProtectionPublication) return;
      requestRouteProtections.confirmPublication(publication, requirements);
      confirmedRouteRequirements = requirements;
    };
    const protectedRoutes = (requirements: RouteRequirements | null) => requirements && JSON.stringify([...new Set(requirements.flatMap(requirement => requirement.routeIds))].sort());
    const managementOrigin = parseManagementOrigin(process.env.BUNGEE_PUBLIC_ORIGIN);
    const trustedProxyAddresses = parseTrustedManagementProxies(process.env.BUNGEE_TRUSTED_MANAGEMENT_PROXIES);
    const stateCall = new AsyncLocalStorage<string>();
    const stagingControl = new AsyncLocalStorage<RepositorySnapshot>();
    const dataPublicationScope = new AsyncLocalStorage<{ active: boolean; tail: Promise<unknown> }>();
    /**
     * P4 plugin peer communication (control side). The canonical control service
     * host is built here so the production `createPluginControlHost` below runs
     * against the peer-enabled adapter, and the authenticated peer WebSocket
     * adapter is installed on the existing master-control listener. All facts
     * (master generation, authority, catalog) are read lazily: they are only
     * known later in startup, while the callbacks are only ever invoked at
     * runtime, after construction.
     */
    const controlPeerFacts = {
      masterGeneration: null as string | null,
      broker: null as ControlPeerBroker | null,
    };
    /**
     * The control identity is ONLY derived from the real published master
     * generation, and the generation is pinned (below) before any control plugin
     * can be reconciled. If a context were ever created earlier this throws
     * loudly instead of freezing a fabricated placeholder identity that would
     * then never match the peer's derivation.
     */
    const controlIdentityFacts = (): PluginPeerKernelFacts => {
      const instance = controlPeerFacts.masterGeneration;
      if (instance === null) throw new Error('plugin control peer identity is not ready');
      return Object.freeze({
        process: 'control' as const, instance,
        generation: Math.max(1, supervisionState?.controller_epoch ?? 0),
        catalog: catalog.hash,
      });
    };
    // Durable commands run on the SAME real durable-state database/namespace the
    // provider plugin sees; without that store no journal is offered at all.
    let journalRecovery: PluginJournalRecovery | null = null;
    let peerJournal: PluginPeerJournalResolver | null = null;
    if (durableState !== undefined) {
      try { peerJournal = createPluginPeerJournalResolver({ client: pluginState, authorizeRecovery: request => journalRecovery?.authorize(request) ?? null }); }
      catch { peerJournal = null; }
    }
    resources.pluginPeerJournal = peerJournal;
    /**
     * P5 channel adapter holder: the service host is created before the peer
     * broker (which owns the single authenticated link), so the adapter is read
     * lazily at context-creation time. It is always assigned before any plugin
     * context can be created.
     */
    const channelAdapterRef: { current: HostChannelAdapter | null } = { current: null };
    const controlServiceHost: PluginServiceHost = new PluginServiceHost('control', {
      identity: (plugin, scope) => pluginPeerLifecycleIdentity(controlIdentityFacts(), plugin, scope),
      resolvePlacement: (request) => controlPeerFacts.broker?.placementResolver(request) ?? null,
      resolveJournal: (request) => request.policy.deduplication === 'none'
        || !journalRecovery?.hasCurrentProof(controlIdentityFacts()) ? null : peerJournal?.resolve(request) ?? null,
      resolveCallee: (request): unknown => {
        const staged = stagingControl.getStore();
        if (staged && staged.revision > resources.repository!.getSnapshot().revision
          && (request.purpose !== 'bootstrap' || request.operationId !== null)) throw new Error('prospective_control_rpc_read_only');
        return controlServiceHost.currentInvocation()?.callee ?? null;
      },
      ensureRemoteRoute: (input) => { controlPeerFacts.broker?.ensureRemoteRoute(input); },
      channels: (input) => {
        if (channelAdapterRef.current === null) throw new Error('plugin channel adapter is not ready');
        return channelAdapterRef.current.createOwner(input);
      },
    });
    const peerBroker = new ControlPeerBroker({
      services: controlServiceHost,
      instance: () => controlPeerFacts.masterGeneration ?? '',
      authority: () => supervisionState === null ? null : Object.freeze({
        controller_epoch: supervisionState.controller_epoch,
        controller_id: supervisionState.current_controller_id!,
      }),
      catalog: () => catalog.hash,
      executorProof: () => journalRecovery?.currentProof ?? null,
      projectInvocation: async (worker, metadata, signal) => {
        if(metadata.purpose==='request'){
          const host=metadata.host as any;
          const caller=metadata.caller.subject.split('@',1)[0];
          if(host?.kind!=='gateway-request' || metadata.caller.scope!=='binding')throw new Error('request_caller_invalid');
          const manifest=catalog.records?.().find(record=>record.name===caller)?.manifest;
          if(!requestServiceDeclared(manifest,metadata.target))throw new Error('request_service_undeclared');
          const target=parseAdmissionTarget(host.target);
          const identity={role:'worker' as const,process_instance_id:worker.worker_instance_id,boot_nonce:worker.boot_nonce,master_generation:worker.master_generation,worker_slot:worker.worker_slot};
          if(!['active','retired'].includes(authorizeStateWorker(identity)))throw new Error('worker_not_admitted');
          const session=resources.workerFactory?.lookupPhysicalSession?.({...worker});
          const status=session?.status;
          if(!status || status.revision===null || status.revision!==host.revision || !status.content_hash || !status.plugin_catalog_hash)throw new Error('request_revision_invalid');
          const snapshot=cachedSnapshot({revision:status.revision,content_hash:status.content_hash,plugin_catalog_hash:status.plugin_catalog_hash});
          const route=snapshot?.aggregate.logical_configuration.routes.find(route=>route.id===target.routeId);
          if(!route || metadata.caller.subject!==`${caller}@route:${route.path}` || !route.plugins.some(binding=>binding.name===caller && binding.enabled) || !snapshot?.aggregate.plugin_activations.some(activation=>activation.plugin_name===caller))throw new Error('request_binding_invalid');
          let verified = target.principal.domain === 'anonymous' && requestRouteProtections.allowsAnonymous(target)
            && allowsDurableAnonymous(target);
          if (target.principal.domain !== 'anonymous') {
            for(const activation of snapshot.aggregate.plugin_activations)if(await resources.pluginControl!.verifyDataPrincipal(activation.plugin_name,target.principal)){verified=true;break;}
          }
          if(!verified || signal.aborted)throw new Error('request_principal_invalid');
          return Object.freeze({kind:'gateway-request',revision:host.revision,target,worker:identity});
        }
        if (metadata.purpose !== 'attempt') throw new Error('business_purpose_invalid');
        const host = metadata.host as any;
        const callerPlugin = metadata.caller.subject.split('@', 1)[0];
        if (metadata.target.provider !== callerPlugin) throw new Error('business_caller_mismatch');
        if (host?.kind === 'admission') {
          const record = (catalog.records?.() ?? []).find(item => item.name === callerPlugin);
          const declaresIngress = Boolean(record?.ingressPath);
          const declaresRpcService = record?.manifest.services?.provides?.some(
            service => service.process === 'control' && service.kind === 'rpc' && service.id === metadata.target.service,
          ) ?? false;
          if (metadata.caller.scope !== 'global' || !declaresIngress || !declaresRpcService) throw new Error('admission_caller_invalid');
          const target = parseAdmissionTarget(host.target);
          const identity = {role: 'worker' as const, process_instance_id: worker.worker_instance_id, boot_nonce: worker.boot_nonce, master_generation: worker.master_generation, worker_slot: worker.worker_slot};
          if (!['active', 'retired'].includes(authorizeStateWorker(identity))) throw new Error('worker_not_admitted');
          return Object.freeze({kind: 'admission', target, worker: identity, proof: host.proof, admissionProof: host.admissionProof});
        }
        if (host?.kind === 'bound') {
          if (!resources.pluginControlBridge || !Number.isSafeInteger(host.revision) || typeof host.endpointId !== 'string' || typeof host.attemptId !== 'string') throw new Error('bound_identity_invalid');
          const invocation = await resources.pluginControlBridge.projectInvocation({worker, body: {revision: host.revision, endpoint_id: host.endpointId, attempt_id: host.attemptId, method: metadata.target.method}}, signal);
          if (invocation.pluginName !== callerPlugin || metadata.caller.scope !== 'binding' || !metadata.caller.subject.endsWith(`#${host.endpointId}`)) throw new Error('bound_caller_mismatch');
          return invocation;
        }
        throw new Error('business_identity_unavailable');
      },
      resolvePeer: (identity) => {
        const session = resources.workerFactory?.lookupPhysicalSession?.({
          master_generation: identity.master_generation,
          worker_instance_id: identity.worker_instance_id,
          worker_slot: identity.worker_slot,
          boot_nonce: identity.boot_nonce,
        });
        if (session === null || session === undefined) return null;
        // Peer-scoped facts: the activation set comes from the serving snapshot
        // identified by THIS peer's own signed status, never from the current
        // configuration and never from the installed manifest set.
        const status = session.status;
        // Candidate status has no served revision yet. Its validated, pinned
        // start target is the exact identity for bootstrap authorization; an
        // unrelated latest configuration must never stand in for either one.
        const sourceIdentity = status.revision === null || status.content_hash === null || status.plugin_catalog_hash === null
          ? session.configurationTarget
          : {
            revision: status.revision, content_hash: status.content_hash, plugin_catalog_hash: status.plugin_catalog_hash,
          };
        const snapshot = sourceIdentity === null
          ? null
          : cachedSnapshot(sourceIdentity) ?? prospectiveSnapshotFor(sourceIdentity);
        const activatedPlugins = Object.freeze(
          (snapshot?.aggregate.plugin_activations ?? []).map(activation => activation.plugin_name),
        );
        const workerProcess = session.process;
        const prospective = sourceIdentity !== null && prospectiveSnapshotFor(sourceIdentity) !== null;
        return Object.freeze({
          credential: session.credential,
          activatedPlugins,
          configurationTarget: session.configurationTarget,
          isProspective: prospective ? () => authorizeStateWorker({
            role: 'worker', process_instance_id: identity.worker_instance_id, boot_nonce: identity.boot_nonce,
            master_generation: identity.master_generation, worker_slot: identity.worker_slot,
          }) === 'unknown' : undefined,
          onExit: (listener: () => void) => workerProcess.subscribeExit(() => listener()),
          verifyExit: async (): Promise<boolean> => {
            if (typeof workerProcess.verifyExactExit !== 'function') return false;
            try { return (await workerProcess.verifyExactExit()) !== null; } catch { return false; }
          },
        });
      },
    });
    controlPeerFacts.broker = peerBroker;
    resources.pluginPeer = peerBroker;
    // The channel adapter is a sibling of the RPC adapter: it shares the peer
    // link owned by the broker and the host communication store for durable
    // reliable-event logs. `setup: false` keeps the audited v14 schema as the
    // single source of the tables (no runtime DDL).
    journalRecovery = new PluginJournalRecovery(pluginState);
    channelAdapterRef.current = new HostChannelAdapter({
      hub: peerBroker.channels, process: 'control', eventLog: pluginState.eventLogFactory,
      snapshotStore: (plugin, options) => pluginState.snapshotStore(plugin, options),
      durableState: (plugin) => durableState.forNamespace(plugin), remoteTransport: () => true,
    });
    // Provider-side lane leases come from the canonical control service host, so
    // a peer-originated task holds the exact providing owner's lease.
    // A peer-originated lane task keeps the caller host's purpose/deadline/signal
    // and is marked authenticated: the peer link already authenticated the peer.
    peerBroker.setChannelProviderLease((plugin, context) =>
      controlServiceHost.beginChannelOperation(plugin, 'global', { ...context, authenticated: true })?.release ?? null);
    resources.pluginControl = createPluginControlHost({
      records: catalog.records?.() ?? [], dependencies: compileOptions.pluginDependencies,
      services: controlServiceHost,
      secretStores, storage, managementOrigin, trustedSource: managementRequestSource,
      durableState: durableState ? name => durableState.forNamespace(name) : undefined,
      isPreparing: name => prospectiveControls.has(name),
      allowPreparedWrites: name => stateCall.getStore() === `management-bootstrap:${name}` || !prospectiveControls.has(name)
        || resources.repository!.getManagementProtection().selectedProvider === name,
      runActivationEffect: (name, run) => (catalog.records?.() ?? []).some(record => record.name === name && record.ingressPath)
        ? enqueueDataPublication(run) : run(),
      runAdmissionOperation: (name, method, payload, callee, task) => {
        const frame = callee as any;
        if (frame?.kind !== 'admission' || !frame.worker || !frame.target) return Promise.reject(new Error('admission_frame_required'));
        return executeStateOperation({plugin: name, method, payload, target: frame.target, proof: frame.proof, admissionProof: frame.admissionProof}, frame.worker, task);
      },
      publishPolicy: async (name) => {
        if (['prepare', 'settle', 'cancel', 'observe'].includes(stateCall.getStore() ?? '') || prospectiveOnly(name)) return;
        if (!controlState.isReady) await refreshRouteProtections();
        else if (!await publishPolicy()) throw new Error('policy_publication_pending');
      },
      validateRouteReferences: (_name, routeIds) => {
        const routes = resources.repository!.getSnapshot().aggregate.logical_configuration.routes;
        return routeIds.every(id => routes.some(route => route.id === id));
      },
      validateRoutingReferences: async (_name, refs) => {
        const logical = resources.repository!.getSnapshot().aggregate.logical_configuration;
        if (refs.routeIds && !refs.routeIds.every(id => logical.routes.some(route => route.id === id))) return false;
        if (refs.serviceIds && !refs.serviceIds.every(id => logical.services.some(service => service.id === id))) return false;
        if (refs.endpointIds) {
          const allEndpointIds = new Set<string>([
            ...logical.routes.flatMap(route => (route.endpoints ?? []).map(endpoint => endpoint.id)),
            ...logical.services.flatMap(service => service.endpoints.map(endpoint => endpoint.id)),
          ]);
          if (!refs.endpointIds.every(id => allEndpointIds.has(id))) return false;
        }
        if (refs.keyIds && refs.keyIds.length > 0) {
          const keys = await readKeyCollection() as {id:string;revokedAt:number|null}[];
          if (!refs.keyIds.every(id => keys.some(key => key.id === id && key.revokedAt === null))) return false;
        }
        return true;
      },
      validateKeyPolicyReferences: async (_name, keyId, policy) => {
        const keys = await readKeyCollection() as {id:string;revokedAt:number|null}[];
        if (!keys.some(key => key.id === keyId && key.revokedAt === null)) return false;
        if (policy === null) return true;
        const candidate = policy as {routes?:readonly string[] | null};
        const routes = resources.repository!.getSnapshot().aggregate.logical_configuration.routes;
        return candidate.routes == null || candidate.routes.every(id => routes.some(route => route.id === id));
      },
      readResourceExtensions: keyId => readKeyExtensions(keyId),
    });
    const managementProviders = new Set((catalog.records?.() ?? []).filter(record => record.manifest.management).map(record => record.name));
    const managementAuth = new ManagementAuthentication(resources.pluginControl,
      () => resources.repository!.getSnapshot().aggregate, managementProviders, managementOrigin,
      () => resources.repository!.getManagementProtection());
    const protections = new DurableRouteProtections(durableState?.forNamespace('core-route-protection'));
    await protections.initialize();
    const routeProtections = protections.routes;
    const allowsDurableAnonymous = ({routeId, entryRouteId}: {routeId: string; entryRouteId?: string}): boolean => {
      for (const ids of routeProtections.values()) {
        if (ids.includes(routeId) || entryRouteId !== undefined && ids.includes(entryRouteId)) return false;
      }
      return true;
    };
    const routeProtectionNames = (catalog.records?.() ?? []).filter(record => record.controlPath).map(record => record.name);
    const refreshRouteProtections = () => protections.refresh(routeProtectionNames.filter(name => !prospectiveOnly(name)), resources.pluginControl!);
    await refreshRouteProtections();
    const guardDataTransition = async (_active: import('@jeffusion/bungee-types').ConfigurationAggregate, next: import('@jeffusion/bungee-types').ConfigurationAggregate, duplicatedRouteId?: string): Promise<Response | null> => {
      await refreshRouteProtections();
      if (duplicatedRouteId && [...routeProtections.values()].some(routeIds => routeIds.includes(duplicatedRouteId))) {
        return Response.json({error:'route_copy_protected'},{status:422});
      }
      for (const [plugin,routeIds] of routeProtections) if (routeIds.length && !next.plugin_activations.some(value => value.plugin_name === plugin)) {
        return Response.json({error:'protected_routes_require_plugin',plugin,routeIds},{status:422});
      }
      return null;
    };
    let runtimeVersion = 0;
    let publicationTail: Promise<unknown> = Promise.resolve();
    const enqueueDataPublication = <T>(run: () => Promise<T>): Promise<T> => {
      const execute = async () => {
        const scope = { active: true, tail: Promise.resolve() as Promise<unknown> };
        try { return await dataPublicationScope.run(scope, run); }
        finally { scope.active = false; await scope.tail; }
      };
      const task = publicationTail.then(execute, execute);
      publicationTail = task;
      return task;
    };
    const acquireDataPublication = async (): Promise<() => void> => {
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      void enqueueDataPublication(async () => {
        entered.resolve();
        await release.promise;
      });
      await entered.promise;
      return release.resolve;
    };
    const nextDataVersion = async (controller: MasterIngressController, signal?: AbortSignal): Promise<number> => {
      const status = await controller.queryRuntimeState(signal) as {version:number};
      return runtimeVersion = Math.max(runtimeVersion, status.version ?? 0) + 1;
    };
    const buildDataPolicy = async (source: RepositorySnapshot): Promise<CandidateDataAdmission> => {
      await refreshRouteProtections();
      const names = new Set(source.aggregate.plugin_activations.map(value => value.plugin_name));
      for (const record of catalog.records?.() ?? []) {
        if (names.has(record.name) && record.ingressPath && record.controlPath
          && resources.pluginControl!.status(record.name) !== 'ready') throw new Error(`Ingress policy control is unavailable: ${record.name}`);
      }
      const plugins = (catalog.records?.() ?? []).flatMap(record => {
        const handle = resources.pluginControl!.get(record.name);
        return names.has(record.name) && record.ingressPath && handle?.control.policy
          ? [{name:record.name,entry:record.ingressPath,catalogHash:catalog.hash,policy:handle.control.policy().value}] : [];
      });
      if (source !== prospectiveSnapshot) return { routeRequirements: protections.requirements(), plugins };
      const requirements = new Map(protections.routes);
      const staged = await protections.read(routeProtectionNames.filter(prospectiveOnly), resources.pluginControl!);
      for (const [name, routeIds] of staged) {
        if (routeIds.length > 0) requirements.set(name, routeIds);
        else requirements.delete(name);
      }
      return { routeRequirements: [...requirements].map(([plugin, routeIds]) => ({ plugin, routeIds })), plugins };
    };
    let pendingRouteProtections: { identity: string; publication: number; previous: RouteRequirements | null; next: RouteRequirements } | null = null;
    const resolveCandidateRouteProtections = (set: AdmissionSet, outcome: 'committed' | 'not_committed') => {
      const pending = pendingRouteProtections;
      if (!pending || pending.identity !== admissionSetIdentity(set)) return;
      pendingRouteProtections = null;
      confirmRouteProtectionPublication(pending.publication, outcome === 'committed' ? pending.next : pending.previous);
    };
    const publishDataStateNow = async (unblock?: DataAdmissionPublication['unblock']): Promise<boolean> => {
      const controller = resources.ingressController;
      if (!controller || !durableState) return false;
      const version = await nextDataVersion(controller);
      const observed = controller.trustedActiveAdmission?.();
      if (observed) resolveCandidateRouteProtections(observed, 'committed');
      const active = controller.trustedAdmissionRegistryIfFresh()?.active;
      const source = active ? cachedSnapshot(active) : null;
      if (!active || !source) return false;
      const policy = await buildDataPolicy(source);
      const publication = protectedRoutes(confirmedRouteRequirements) === protectedRoutes(policy.routeRequirements)
        ? null : beginRouteProtectionPublication();
      await controller.publishRuntimeState({ ...policy, version, admissionSequence:active.admission_sequence, ...(unblock ? {unblock} : {}) });
      const confirmed = await controller.queryRuntimeState() as {version:number};
      if (confirmed.version === version && publication !== null) confirmRouteProtectionPublication(publication, policy.routeRequirements);
      return confirmed.version === version;
    };
    const publishDataState = () => {
      const scope = dataPublicationScope.getStore();
      if (!scope?.active) return enqueueDataPublication(() => publishDataStateNow());
      const publication = scope.tail.then(() => publishDataStateNow());
      scope.tail = publication.catch(() => undefined);
      return publication;
    };
    publishPolicy = publishDataState;
    type StateLease = {worker:string;principal:string;plugin:string};
    const stateLeases = new Map<string,StateLease>();
    const requestLeaseState = durableState?.forNamespace('core-worker-request-leases');
    const leaseState = durableState?.forNamespace('core-worker-state-leases');
    for (const record of await leaseState?.list() ?? []) if (record.value !== null) stateLeases.set(record.key,record.value as StateLease);
    const saveStateLease = async (id:string,lease:StateLease | null) => {
      const previous = await leaseState?.get(id);
      await leaseState?.transact([{key:id,expectedVersion:previous?.version ?? 0,value:lease ? {...lease} : null}]);
      if (lease) stateLeases.set(id,lease); else stateLeases.delete(id);
    };
    const retainedControlNames = async (): Promise<readonly string[]> => {
      const names = new Set<string>([...stateLeases.values()].map(value => value.plugin));
      const retain = (snapshot: RepositorySnapshot): void => {
        for (const name of activeControlNames(snapshot, catalog)) names.add(name);
      };
      retain(resources.repository!.getSnapshot());
      const owner = await resources.repository!.getActivePublication();
      if (owner !== null) retain(owner.snapshot);
      for (const snapshot of inflightSnapshots.keys()) retain(snapshot);
      for (const [process, snapshot] of servingSnapshots) {
        if (resources.workerFactory?.owns(process)) retain(snapshot);
      }
      retainIngressSnapshots();
      for (const key of retainedIngressSnapshots) {
        const snapshot = admissionSnapshots.get(key);
        if (snapshot) retain(snapshot);
      }
      try { const management = managementAuth.selected(); if (management !== null) names.add(management); } catch { /* invalid management state is reported by the control API */ }
      // Re-read after storage IPC, so a queued task never restores a stale desired set.
      retain(resources.repository!.getSnapshot());
      return pluginDependencies.closure(names);
    };
    let controlReconciliationStopped = false;
    const controlReconciliationTasks = new Set<Promise<void>>();
    const reconcileControl = async (): Promise<void> => {
      if (controlReconciliationStopped || !hasControlPlugins) return;
      const names = await retainedControlNames();
      if (controlReconciliationStopped) return;
      try { await resources.pluginControl!.reconcile(names); }
      catch (error) {
        logger.warn({error:serializeErrorChain(error)}, 'Plugin control reconciliation degraded');
      }
    };
    const synchronizeControl = (): Promise<void> => controlApi === null
      ? reconcileControl() : controlApi.synchronizeControl(reconcileControl);
    const scheduleControlReconciliation = (): void => {
      if (controlReconciliationStopped || !hasControlPlugins || controlPeerFacts.masterGeneration === null) return;
      // Invocation and ingress callbacks must return before their own teardown can wait for them.
      const task = Promise.resolve().then(synchronizeControl).catch(error => {
        logger.warn({error:serializeErrorChain(error)}, 'Plugin control reconciliation deferred');
      }).finally(() => { controlReconciliationTasks.delete(task); });
      controlReconciliationTasks.add(task);
    };
    const stopControlReconciliation = async (): Promise<void> => {
      controlReconciliationStopped = true;
      await Promise.all([...controlReconciliationTasks]);
    };
    resources.stopBackgroundTasks = stopControlReconciliation;
    const requireDataControlReady = async (snapshot: RepositorySnapshot, insideControlMutation = false): Promise<void> => {
      if (!hasControlPlugins) return;
      if (insideControlMutation) await stagingControl.run(snapshot, reconcileControl);
      else await synchronizeControl();
      const required = new Set<string>();
      if (insideControlMutation) for (const name of prospectiveControls) required.add(name);
      const declarations = pluginDependencies.serviceDeclarations();
      const active = new Set(snapshot.aggregate.plugin_activations.map(activation => activation.plugin_name));
      const runtimeConfig = createRuntimeEligibleConfig(compileRuntimeConfigSnapshot(snapshot).config, runtimePluginMetadata, active);
      // Workers declare dispatch targets during initialization, so retain every configured service root.
      const dispatchBindings = (runtimeConfig.services ?? [])
        .flatMap(service => resolveReachableEndpoints(service, runtimeConfig.services))
        .flatMap(endpoint => endpoint.plugins ?? []).map(normalizePluginConfig);
      const workerNames = new Set([...collectDeclaredPluginConfigs(runtimeConfig), ...dispatchBindings]
        .filter(binding => binding.enabled !== false).map(binding => binding.name));
      for (const {plugin_name: name} of snapshot.aggregate.plugin_activations) {
        const record = catalog.records?.().find(record => record.name === name);
        // Ingress policies are published from the same component's control handle.
        if (record?.ingressPath && record.controlPath) required.add(name);
        for (const consumption of declarations.get(name)?.consumes ?? []) {
          if (consumption.process === 'control'
            || (consumption.process === 'worker' && !workerNames.has(name))
            || (consumption.process === 'ingress' && !record?.ingressPath)) continue;
          const publications = declarations.get(consumption.plugin)?.provides ?? [];
          if (publications.some(publication => publication.process === 'control'
            && publication.id === consumption.id && publication.version === consumption.version
            && (publication.kind ?? 'local') === (consumption.kind ?? 'local'))) required.add(consumption.plugin);
        }
      }
      for (const name of required) {
        const record = catalog.records?.().find(record => record.name === name);
        if (record?.controlPath && resources.pluginControl!.status(name) !== 'ready') {
          throw new Error(`Required data-plane control is unavailable: ${name}`);
        }
      }
    };
    resources.admission = dependencies.createAdmission();
    const transportSecret = dependencies.createIngressController !== undefined
      ? (material === undefined
        ? (() => { throw new MasterRuntimeError('startup_incomplete', 'BUNGEE_PLUGIN_SECRETS_KEY is required for ingress'); })()
        : (dependencies.deriveTransportSecret === undefined
          ? (() => { throw new MasterRuntimeError('startup_incomplete', 'stable transport derivation is unavailable'); })()
          : dependencies.deriveTransportSecret(material.key, supervisionState!.instance_id)))
      : Buffer.alloc(32).toString('base64url');
    const scopeSettlements = new Map<string,Promise<unknown>>();
    const authorizeStateWorker = (worker: import('../rate-limit').RateLimitWorkerIdentity): string => {
        const process = resources.workerFactory?.snapshot?.().find(candidate =>
          candidate.identity.master_generation === worker.master_generation
          && candidate.identity.worker_instance_id === worker.process_instance_id
          && candidate.identity.worker_slot === worker.worker_slot
          && (candidate as ConfigPublicationWorkerProcess & {bootNonce?:string|null}).bootNonce === worker.boot_nonce);
        if (!process || !resources.workerFactory!.owns(process)) return 'unknown';
        const registry = resources.ingressController?.trustedAdmissionRegistryIfFresh();
        const matches = (set: import('../ingress').AdmissionSet | null | undefined) => set?.workers.some(value =>
          value.master_generation === worker.master_generation && value.worker_instance_id === worker.process_instance_id
          && value.boot_nonce === worker.boot_nonce && value.worker_slot === worker.worker_slot);
        return matches(registry?.active) ? 'active' : registry?.retired.some(matches) ? 'retired' : 'unknown';
    };
    const executeStateOperation = async (call: WorkerStateRpcCall, worker: import('../rate-limit').RateLimitWorkerIdentity, task: (target: import('../plugin-extensions').AdmissionTarget) => unknown | Promise<unknown>): Promise<unknown> => {

        const execute = async () => {
        const id = 'lease:'+createHash('sha256').update(JSON.stringify([call.plugin,call.target.requestId,call.target.attemptId])).digest('hex');
        const workerId = JSON.stringify(worker), principal = JSON.stringify(call.target.principal);
        const handle = resources.pluginControl!.get(call.plugin);
        if (!handle || !handle.durableState || handle.status !== 'ready' || handle.lifetime.signal.aborted) throw new Error('plugin_state_unavailable');
        if (call.method === 'observe') {
          // A signed terminal observation cannot open a request lease or authorize another attempt.
          const scope = { worker, target: call.target, plugin: call.plugin, snapshot: (call.payload as {snapshot: unknown}).snapshot };
          if (!call.proof || handle.control.settlementAffectsPolicy !== false
            || !resources.ingressController?.verifyObservation(scope, call.proof)) throw new Error('invalid_observation_proof');
          return stateCall.run(call.method, () => task(call.target));
        }
        const lease = stateLeases.get(id);
        const requestLeaseId = 'request:'+createHash('sha256').update(JSON.stringify([call.plugin,call.target.requestId])).digest('hex');
        const requestLease = (await requestLeaseState?.get(requestLeaseId))?.value as StateLease | null | undefined;
        if (requestLease && (requestLease.worker !== workerId || requestLease.principal !== principal)) throw new Error('request_lease_mismatch');
        const active = resources.ingressController?.trustedActiveAdmissionIfFresh();
        const serving = active ? cachedSnapshot({revision:active.revision,content_hash:active.content_hash,plugin_catalog_hash:active.plugin_catalog_hash}) : null;
        const enabled = serving?.aggregate.plugin_activations.some(value => value.plugin_name === call.plugin);
        if (lease && (lease.worker !== workerId || lease.principal !== principal)) throw new Error('state_lease_mismatch');
        const activeWorker = active?.workers.some(value => value.master_generation === worker.master_generation && value.worker_instance_id === worker.process_instance_id && value.boot_nonce === worker.boot_nonce && value.worker_slot === worker.worker_slot);
        if (!lease && !requestLease && (!activeWorker || !enabled || !['prepare','status'].includes(call.method))) throw new Error('state_lease_required');
        const scopeKey = call.target.principal.domain === 'anonymous' ? '__anonymous__' : call.target.principal.keyId;
        if (call.method === 'prepare') {
          if (!requestLease) {
            let verified = call.target.principal.domain === 'anonymous' && allowsDurableAnonymous(call.target);
            if (!verified && call.target.principal.domain === 'anonymous'
              && call.target.internalDispatch?.targetType === 'route' && call.target.entryRouteId
              && call.target.entryRouteId !== call.target.routeId
              && allowsDurableAnonymous({routeId: call.target.entryRouteId}) && call.admissionProof) {
              verified = resources.ingressController?.verifyInternalAnonymousAdmission(worker, call.target, call.admissionProof) === true;
            }
            if (!verified && call.target.principal.domain !== 'anonymous') {
              for (const activation of serving?.aggregate.plugin_activations ?? []) {
                if (await resources.pluginControl!.verifyDataPrincipal(activation.plugin_name,call.target.principal)) { verified = true; break; }
              }
            }
            if (!verified) throw new Error('invalid_state_principal');
          }
          if (!lease && stateLeases.size >= 100000) throw new Error('state_lease_capacity');
          if (!lease) await saveStateLease(id,{worker:workerId,principal,plugin:call.plugin});
          if (!requestLease) await requestLeaseState?.transact([{key:requestLeaseId,expectedVersion:0,value:{worker:workerId,principal,plugin:call.plugin}}]);
        }
        const publishesPolicy = handle.control.settlementAffectsPolicy !== false;
        if (publishesPolicy && call.method === 'settle') await resources.ingressController!.freezePluginKey(call.plugin,scopeKey);
        const result = await stateCall.run(call.method, () => task(call.target));
        if (call.method === 'settle' || call.method === 'cancel') {
          if (publishesPolicy && !await publishDataStateNow([{plugin:call.plugin,keyId:scopeKey}])) throw new Error('state_publication_pending');
          await saveStateLease(id,null);
          scheduleControlReconciliation();
        }
        return result;
        };
        if (call.method !== 'settle' && call.method !== 'cancel') return execute();
        const scopeKey = call.target.principal.domain === 'anonymous' ? '__anonymous__' : call.target.principal.keyId;
        const scope = JSON.stringify([call.plugin,scopeKey]);
        const settlementTask = (scopeSettlements.get(scope) ?? Promise.resolve()).catch(()=>undefined)
          .then(() => enqueueDataPublication(execute));
        scopeSettlements.set(scope,settlementTask);
        try { return await settlementTask; } finally { if (scopeSettlements.get(scope) === settlementTask) scopeSettlements.delete(scope); }
    };
    let storageRpc: ((request: Request) => Promise<Response>) | null = null;
    resources.controlListener = dependencies.createManagementListener({
      profile: 'master-control',
      hostname: '127.0.0.1',
      port: options.masterControlPort,
      shutdownTimeoutMs: options.shutdownTimeoutMs,
      controlApi: { handle: async request => new URL(request.url).pathname === PLUGIN_STORAGE_RPC_PATH
        ? storageRpc?.(request) ?? Response.json({error:'storage_unavailable'},{status:503}) : null },
      internalPluginPeer: peerBroker.websocket,
      ...(daemonBootstrap === null ? {} : {
        daemonControl: {
          get accepted() { return daemonControl?.accepted ?? false; },
          handle: (request: Request, context?: import('../daemon-control/shutdown').DaemonControlRequestContext) =>
            daemonControl?.handle(request, context)
              ?? Promise.resolve(Response.json({ error: 'service_unavailable' }, { status: 503 })),
        },
      }),
    });
    resources.controlListener.start();
    resources.listener = dependencies.createManagementListener({
      profile: 'management',
      health: updateReadiness = () => {
        const registry = resources.ingressController?.trustedActiveAdmissionIfFresh?.();
        const admitted = trackedAdmission.snapshot();
        const data = !!registry && registry.workers.length > 0 && admitted.length === registry.workers.length
          && admitted.every(worker => resources.workerFactory?.owns(worker.process) === true
            && registry.workers.some(peer => peer.worker_instance_id === worker.process.identity.worker_instance_id
              && peer.boot_nonce === worker.boot_nonce && peer.master_generation === worker.process.identity.master_generation));
        const management = !controlState.isStopping && dependencies.runtimeRecovery?.state !== 'stopped' && configurationStorageHealthy && pluginStorageHealthy
          && resources.stats?.healthy?.() !== false
          && managementAuth.available();
        const snapshot = resources.repository!.getSnapshot();
        return {live:true,management,data,degraded:!management || !data || controlState.admissionRecovering
          || registry?.revision !== snapshot.revision || registry?.content_hash !== snapshot.content_hash};
      },
      trustedProxyAddresses,
      hostname: options.managementHost,
      port: options.managementPort,
      shutdownTimeoutMs: options.shutdownTimeoutMs,
      controlApi: {
        handle: (request) => {
          if (dependencies.runtimeRecovery?.state === 'stopped') {
            return Promise.resolve(Response.json(
              { error: 'runtime_stopped', ...(dependencies.runtimeRecovery.reason ? { reason: dependencies.runtimeRecovery.reason } : {}) },
              { status: 503, headers: { 'cache-control': 'no-store' } },
            ));
          }
          return controlApi?.handle(request)
            ?? Promise.resolve(Response.json({ error: 'service_unavailable' }, { status: 503 }));
        },
      },
      masterUIHandler: (request) => masterUIHandler?.(request) ?? Promise.resolve(null),
    });
    resources.listener.start();
    let recoveryGateActive = false;
    let recoveryGateGeneration = 0;
    let recoveryGateStopped = false;
    let recoveryGateController = new AbortController();
    const recoveryGateListeners = new Set<{ readonly generation: number; readonly listener: () => void }>();
    const ingressBootRecoveryGate: MasterRuntimeIngressBootRecoveryGate & {
      activate(): number;
      release(generation: number): void;
      cancel(): void;
      isActive(): boolean;
    } = {
      get generation() { return recoveryGateGeneration; },
      isCurrent: (generation) => recoveryGateActive && generation === recoveryGateGeneration,
      isActive: () => recoveryGateActive,
      get signal() { return recoveryGateController.signal; },
      subscribeReleased(generation, listener) {
        const entry = { generation, listener };
        recoveryGateListeners.add(entry);
        return () => { recoveryGateListeners.delete(entry); };
      },
      activate() {
        if (recoveryGateStopped) return recoveryGateGeneration;
        recoveryGateGeneration += 1;
        recoveryGateActive = true;
        recoveryGateController.abort('ingress boot changed');
        recoveryGateController = new AbortController();
        return recoveryGateGeneration;
      },
      release(generation: number) {
        if (!ingressBootRecoveryGate.isCurrent(generation)) return;
        recoveryGateActive = false;
        for (const entry of [...recoveryGateListeners]) {
          if (entry.generation !== generation && entry.generation !== 0) continue;
          try { entry.listener(); } catch { /* recovery gate release must not strand the callback */ }
        }
      },
      cancel() {
        recoveryGateStopped = true;
        recoveryGateActive = false;
        recoveryGateTokens.clear();
        recoveryGateController.abort('master recovery stopped');
      },
    };
    const recoveryGateTokens = new Map<number, number>();
    const onNewBootAccepted = (event: Extract<MasterIngressRecoveryEvent, { readonly kind: 'new_boot' }>): void => {
      // Controller accepts replacement only after the previous captured OS identity is dead/mismatched.
      endRequestLogOwner({ownerId:`${event.previous.process_instance_id}:${event.previous.boot_nonce}`,
        endedAt:Date.now(), reason:'process_replaced'});
      beginRouteProtectionPublication();
      pendingRouteProtections = null;
      const generation = ingressBootRecoveryGate.activate();
      if (!ingressBootRecoveryGate.isCurrent(generation)) return;
      recoveryGateTokens.clear();
      recoveryGateTokens.set(event.token, generation);
      controlState.setAdmissionRecovering(true);
      const session = resources.ingressController?.authenticatedRateLimitSession(event.token) ?? null;
      if (session !== null) resources.workerFactory?.setRateLimitSession(session);
    };
    let recoveredCallback: (event: MasterIngressRecoveryEvent) => Promise<MasterIngressRecoveryResult | void> = async (event) =>
      event.kind === 'new_boot' ? 'retryable' : undefined;
    const refreshIngressLockBinding = (): Promise<boolean> => {
      if (!wholeInstanceSupervised) return Promise.resolve(true);
      if (controlState.isStopping || !configurationStorageHealthy) return Promise.resolve(false);
      return bindAttachedIngressLock(resources.ingressController!, resources.repository!, material!.key,
        supervisionState!.instance_id, ingressInstanceLockPath, runtimeClockId);
    };
    if (dependencies.createIngressController !== undefined) {
      resources.ingressController = dependencies.createIngressController({
        rootKey: material!.key,
        instanceId: supervisionState!.instance_id,
        controllerId: supervisionState!.current_controller_id!,
        controllerEpoch: supervisionState!.controller_epoch,
        controlPort: options.ingressControlPort ?? 3010,
        publicHost: options.host,
        publicPort: options.port,
        instanceLockPath: ingressInstanceLockPath,
        accessLogDbPath: dependencies.context.accessLogDbPath,
        transportSecret,
        executable: dependencies.context.executable,
        entry: dependencies.context.entry,
        cwd: dependencies.context.cwd,
        now: dependencies.clock.now,
        monotonicNow: () => performance.now(),
        onRecovered: (event) => recoveredCallback(event),
        onNewBootAccepted,
        onAdmissionResolved: async ({ target, outcome, previousActive }) => {
          resolveCandidateRouteProtections(target, outcome);
          if (ingressBootRecoveryGate.isActive()) {
            controlState.setAdmissionRecovering(true);
            resources.pluginControlBridge?.syncActiveAdmission();
            return;
          }
          if (outcome === 'not_committed') {
            controlState.setAdmissionRecovering(true);
            // A failed repair may have included workers still serving in the old set.
            const workers = target.workers.filter(worker => !previousActive?.workers.some(active =>
              active.master_generation === worker.master_generation && active.worker_instance_id === worker.worker_instance_id
              && active.boot_nonce === worker.boot_nonce && active.worker_slot === worker.worker_slot));
            if (workers.length) await resources.workerFactory?.discardConfirmedUncommitted({ ...target, workers });
            resources.pluginControlBridge?.syncActiveAdmission();
            return;
          }
          if (startupServing !== null && startupServing.length === target.workers.length
            && startupServing.every((worker) => target.workers.some((candidate) =>
              candidate.master_generation === worker.process.identity.master_generation
              && candidate.worker_instance_id === worker.process.identity.worker_instance_id
              && candidate.worker_slot === worker.process.identity.worker_slot
              && candidate.boot_nonce === worker.boot_nonce
              && candidate.private_port === worker.private_port))) {
            trackedAdmission.adoptCommitted(startupServing, target);
            const snapshotsReady = await trackRememberedServing(startupServing);
            await resources.workerFactory!.markCommitted(startupServing.map(({ process }) => process));
            await refreshCandidateOccupancy();
            const current = resources.repository!.getSnapshot();
            controlState.setAdmissionRecovering(!snapshotsReady || target.revision !== current.revision
              || target.content_hash !== current.content_hash || target.plugin_catalog_hash !== catalog.hash);
            scheduleControlReconciliation();
          }
          resources.pluginControlBridge?.syncActiveAdmission();
        },
      });
      await resources.ingressController.connect();
      if (wholeInstanceSupervised) await refreshIngressLockBinding();
      controlState.setAdmissionRecovering(resources.ingressController.hasTrustedActiveAdmission() === true);
      const registry = resources.ingressController.trustedAdmissionRegistryIfFresh();
      for (const serving of [registry?.active, registry?.prepared, ...(registry?.retired ?? [])]) if (serving) await loadSnapshot(serving);
    }
    const installStorageRpc = (generation: string): void => {
      storageRpc = createSignedWorkerRpcServer({transportSecret,
        identity: {role:'ingress', process_instance_id:generation, boot_nonce:generation},
        authorizeWorker(worker) {
          const physical = resources.workerFactory?.lookupPhysicalSession?.({master_generation:worker.master_generation,
            worker_instance_id:worker.process_instance_id,worker_slot:worker.worker_slot,boot_nonce:worker.boot_nonce});
          // A shutdown ACK stops admission before plugin queues drain. Keep the exact
          // physical session's namespaced storage until exit/ownership revocation.
          return physical && resources.workerFactory!.owns(physical.process) ? 'active' : 'unknown';
        },
        async handle(operation, payload, worker) {
          if (!['storage','observe'].includes(operation) || !payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('invalid_storage_rpc');
          const value = payload as {namespace:unknown;operation:unknown;args:unknown};
          if (Object.keys(value).sort().join() !== 'args,namespace,operation' || typeof value.namespace !== 'string'
            || typeof value.operation !== 'string' || (operation === 'storage' && !(PLUGIN_STORAGE_OPERATIONS as readonly unknown[]).includes(value.operation)) || !Array.isArray(value.args)) throw new Error('invalid_storage_rpc');
          const physical = resources.workerFactory?.lookupPhysicalSession?.({master_generation:worker.master_generation,
            worker_instance_id:worker.process_instance_id,worker_slot:worker.worker_slot,boot_nonce:worker.boot_nonce});
          if (!physical || !resources.workerFactory!.owns(physical.process)) throw new Error('worker_not_owned');
          const status = physical.status;
          const target = status.revision !== null && status.content_hash !== null && status.plugin_catalog_hash !== null
            ? {revision:status.revision,content_hash:status.content_hash,plugin_catalog_hash:status.plugin_catalog_hash}
            : physical.configurationTarget;
          const prospective = target ? prospectiveSnapshotFor(target) : null;
          const snapshot = target ? cachedSnapshot(target) ?? prospective : null;
          if (!snapshot?.aggregate.plugin_activations.some(activation => activation.plugin_name === value.namespace)) throw new Error('plugin_storage_namespace_forbidden');
          if (prospective && authorizeStateWorker(worker) === 'unknown'
            && (operation !== 'storage' || !['get', 'readStrict', 'keys'].includes(value.operation))) {
            throw new Error('prospective_worker_storage_read_only');
          }
          if (operation === 'observe') {
            const methods=resources.stats?.observationAdapter?.(value.namespace);
            if (!methods || !Object.hasOwn(methods,value.operation)) throw new Error('observation_capability_unavailable');
            return resources.stats!.observe!(value.namespace,value.operation,value.args);
          }
          return pluginState.storageOperation(value.namespace, value.operation as PluginStorageOperation, value.args);
        },
      });
    };
    resources.controlListener.ready?.();
    const launch = dependencies.resolveWorkerLaunch({
      executable: dependencies.context.executable,
      entry: dependencies.context.entry,
    });
    const workerFactoryBase = {
      launch,
      cwd: dependencies.context.cwd,
      transportSecret,
      accessLogDbPath: dependencies.context.accessLogDbPath,
      configDbPath: options.configDbPath,
      shutdownTimeoutMs: options.shutdownTimeoutMs,
    };
    const syncPluginControlAdmission = (): void => {
      resources.pluginControlBridge?.syncActiveAdmission();
      scheduleControlReconciliation();
    };
    let logCleanupReady = false;
    let logCleanupStarted = false;
    const logCleanupStartFailed = (error: unknown): void => {
      logCleanupStarted = false;
      if (!controlState.isStopping) logger.warn({ error: serializeErrorChain(error) }, 'Log cleanup startup failed');
    };
    const startLogCleanupIfReady = (): void => {
      if (logCleanupStarted || !controlState.isReady || !resources.stats?.startCleanup) return;
      try {
        const { management, data } = updateReadiness();
        if (!management || !data) return;
        logCleanupReady = true;
        logCleanupStarted = true;
        void Promise.resolve(resources.stats.startCleanup()).catch(logCleanupStartFailed);
      } catch (error) {
        logCleanupStartFailed(error);
      }
    };
    const evidenceKey = (worker: Pick<ServingConfigWorker, 'revision' | 'content_hash' | 'plugin_catalog_hash'>): string =>
      `${worker.revision}:${worker.content_hash}:${worker.plugin_catalog_hash}`;
    const claimPublication = async (): Promise<ActiveConfigurationPublication | null> => {
      if (controlState.isStopping) return null;
      if (resources.repository!.applyPendingRequestLogsDefault !== undefined
        && await resources.repository!.getActivePublication() === null && !controlState.isStopping) {
        await resources.repository!.applyPendingRequestLogsDefault(Array.from({ length: options.workerCount }, (_, slot) => slot));
      }
      if (controlState.isStopping) return null;
      return resources.repository!.claimPublicationTarget(catalog.hash, dependencies.clock.now());
    };
    const trackServing = (
      workers: readonly ServingConfigWorker[],
      snapshot: ReturnType<MasterProcessRepository['getSnapshot']>,
    ): void => {
      for (const worker of workers) {
        if (worker.revision === snapshot.revision
          && worker.content_hash === snapshot.content_hash
          && worker.plugin_catalog_hash === catalog.hash) {
          servingSnapshots.set(worker.process, snapshot);
        }
      }
    };
    const rememberSnapshot = async (
      snapshot: ReturnType<MasterProcessRepository['getSnapshot']>,
      signal?: PublicationCancellationSignal,
    ): Promise<void> => {
      const key = `${snapshot.revision}:${snapshot.content_hash}:${catalog.hash}`;
      if (admissionSnapshots.has(key)) return;
      throwIfPublicationCancelled(signal);
      await resources.repository!.appendServingSnapshot(snapshot, catalog.hash);
      throwIfPublicationCancelled(signal);
      admissionSnapshots.set(key, snapshot);
    };
    const servingSnapshotFor = async (
      worker: ServingConfigWorker,
      signal?: PublicationCancellationSignal,
    ): Promise<RepositorySnapshot | null> => {
      if (worker.plugin_catalog_hash !== catalog.hash) return null;
      const current = resources.repository!.getSnapshot();
      if (worker.revision === current.revision && worker.content_hash === current.content_hash) {
        await rememberSnapshot(current, signal);
        return current;
      }
      const key = { revision: worker.revision, content_hash: worker.content_hash, plugin_catalog_hash: worker.plugin_catalog_hash };
      return prospectiveSnapshotFor(key) ?? loadSnapshot(key);
    };
    const trackRememberedServing = async (
      workers: readonly ServingConfigWorker[],
      signal?: PublicationCancellationSignal,
    ): Promise<boolean> => {
      let complete = true;
      for (const worker of workers) {
        throwIfPublicationCancelled(signal);
        const snapshot = await servingSnapshotFor(worker, signal);
        if (snapshot === null) { complete = false; continue; }
        trackServing([worker], snapshot);
      }
      return complete;
    };
    const assertIngressBootRecoveryGateOpen = (): void => {
      if (ingressBootRecoveryGate.isActive()) throw new Error('ingress boot recovery gate is active');
    };
    const assertIngressBootRecoveryGeneration = (generation: number): void => {
      if (controlState.isStopping) return;
      if (ingressBootRecoveryGate.generation !== generation || ingressBootRecoveryGate.isCurrent(generation)) {
        throw new Error('ingress boot recovery generation is stale');
      }
    };
    const originalPrepare = resources.admission.prepare.bind(resources.admission);
    const requestLogCollectors = (catalog.records?.() ?? []).filter(record => record.manifest.capabilities.includes('requestLogging'));
    let committedAdmission: readonly ServingConfigWorker[] = [];
    const trackedAdmission: MasterProcessAdmission = {
      prepare(workers, signal?: AbortSignal, handoffTimeoutMs?: number, websocketMaxConnections?: number | null, websocketMaxMessageBytes?: number) {
        type AdmissionSideState =
          | 'prepared' | 'commit_sent' | 'committed' | 'aborted' | 'boot_disappeared' | 'uncertain';
        type AdmissionSide = {
          handle: (PreparedWorkerAdmission & { commit(dataAdmission?: CandidateDataAdmission): Promise<void> }) | null;
          state: AdmissionSideState | null;
          abortPromise: Promise<void> | null;
        };
        const local: AdmissionSide = { handle: null, state: null, abortPromise: null };
        const remote: AdmissionSide = { handle: null, state: null, abortPromise: null };
        let candidatePolicy: { set: AdmissionSet; snapshot: RepositorySnapshot; prepared?: CandidateDataAdmission } | null = null;
        let releasePolicyQueue: (() => void) | null = null;
        const gateGeneration = ingressBootRecoveryGate.generation;
        const gateSignal = ingressBootRecoveryGate.signal;
        const admissionSignal = signal === undefined ? gateSignal : AbortSignal.any([signal, gateSignal]);
        let abortRequested = admissionSignal.aborted;
        let operationSettled = false;
        let removeAbortListener: (() => void) | null = null;
        const abortSide = async (side: AdmissionSide): Promise<void> => {
          if (side.handle === null || side.state !== 'prepared') return;
          if (side.abortPromise === null) {
            const handle = side.handle;
            side.abortPromise = Promise.resolve().then(() => handle.abort()).then(() => {
              side.state = 'aborted';
            }).finally(() => {
              side.abortPromise = null;
            });
          }
          await side.abortPromise;
        };
        let abortPreparedPromise: Promise<void> | null = null;
        let abortRescanRequested = false;
        const abortPrepared = (): Promise<void> => {
          if (abortPreparedPromise === null) {
            abortPreparedPromise = (async () => {
              const errors: unknown[] = [];
              do {
                abortRescanRequested = false;
                try { await abortSide(remote); } catch (error) { errors.push(error); }
                try { await abortSide(local); } catch (error) { errors.push(error); }
              } while (abortRescanRequested);
              if (operationSettled && local.state !== 'prepared' && remote.state !== 'prepared') finishHandle();
              if (errors.length > 0) throw new AggregateError(errors, 'worker admission abort failed');
            })().finally(() => {
              abortPreparedPromise = null;
            });
          }
          return abortPreparedPromise;
        };
        const checkPrepare = (commitMayHaveBeenSent = false): void => {
          assertIngressBootRecoveryGateOpen();
          if (!controlState.isStopping && ingressBootRecoveryGate.generation !== gateGeneration) {
            throw new Error('ingress boot recovery generation is stale');
          }
          throwIfPublicationCancelled(admissionSignal, commitMayHaveBeenSent);
        };
        const onAbort = (): void => {
          abortRequested = true;
          void abortPrepared().catch(() => undefined);
        };
        admissionSignal.addEventListener('abort', onAbort);
        removeAbortListener = () => admissionSignal.removeEventListener('abort', onAbort);
        const finishHandle = (): void => {
          removeAbortListener?.();
          removeAbortListener = null;
          if (releasePolicyQueue !== null) {
            releasePolicyQueue();
            releasePolicyQueue = null;
            if (prospectiveCommitted) {
              prospectiveControls.clear();
              scheduleControlReconciliation();
            }
          }
        };
        const register = (side: AdmissionSide, handle: PreparedWorkerAdmission): void => {
          side.handle = handle;
          side.state = 'prepared';
          if (abortRequested) {
            abortRescanRequested = abortPreparedPromise !== null;
            void abortPrepared().catch(() => undefined);
          }
        };
        const operation = (async (): Promise<PreparedWorkerAdmission> => {
          try {
            checkPrepare();
            const localPrepared = await originalPrepare(workers, admissionSignal, handoffTimeoutMs, websocketMaxConnections, websocketMaxMessageBytes);
            register(local, localPrepared);
            checkPrepare();
            if (abortRequested) {
              await abortPrepared();
              throw admissionSignal.reason ?? new Error('worker admission was aborted');
            }
            if (resources.ingressController !== null && workers.length === options.workerCount) {
              const prospective = workers[0] && prospectiveSnapshotFor(workers[0]);
              const source = (requestLogCollectors.length > 0 || durableState) && workers[0] ? await servingSnapshotFor(workers[0], admissionSignal) : null;
              if (requestLogCollectors.length > 0 && !source) throw new Error('request_log_collector_snapshot_unavailable');
              const activeCollectors = requestLogCollectors.filter(record =>
                source?.aggregate.plugin_activations.some(activation => activation.plugin_name === record.name));
              if (activeCollectors.length > 1) throw new Error('multiple_active_request_log_collectors');
              const collector = activeCollectors[0];
              if (collector && !collector.ingressPath) throw new Error('request_log_collector_entry_unavailable');
              if (durableState && prospective) {
                releasePolicyQueue = await acquireDataPublication();
                checkPrepare();
              }
              const activePolicyVersion = durableState && prospective
                ? (await resources.ingressController.status()).dataAdmission?.version : undefined;
              const preparedPolicy = durableState && prospective
                ? snapshotJsonGraph(await buildDataPolicy(prospective)) as unknown as CandidateDataAdmission : undefined;
              if (preparedPolicy !== undefined && activePolicyVersion === undefined) throw new Error('active admission policy version is unavailable');
              checkPrepare();
              const remotePrepared = await resources.ingressController.prepare(workers, admissionSignal, handoffTimeoutMs,
                websocketMaxConnections, websocketMaxMessageBytes, collector?.ingressPath, preparedPolicy);
              register(remote, remotePrepared);
              if (preparedPolicy !== undefined) prospectivePolicy = { input: preparedPolicy, activeVersion: activePolicyVersion! };
              if (durableState) {
                const prepared = resources.ingressController.trustedAdmissionRegistryIfFresh()?.prepared;
                const policySource = source ?? (workers[0] ? await servingSnapshotFor(workers[0], admissionSignal) : null);
                if (!prepared || !policySource) throw new Error('admission_policy_publication_pending');
                candidatePolicy = { set: prepared, snapshot: policySource, prepared: preparedPolicy };
              }
              checkPrepare();
              if (abortRequested) {
                await abortPrepared();
                throw admissionSignal.reason ?? new Error('worker admission was aborted');
              }
            } else if (resources.ingressController !== null) {
              controlState.setAdmissionRecovering(true);
            }
            let commitPromise: Promise<void> | null = null;
            const runCommit = async (): Promise<void> => {
              const previous = workers.map((worker) => [worker.process, servingSnapshots.get(worker.process)] as const);
              const previousAdmission = committedAdmission;
              const checkCommit = (): void => {
                checkPrepare();
                if (abortRequested) throw admissionSignal.reason ?? new Error('worker admission was aborted');
              };
              const commitSide = async (side: AdmissionSide, dataAdmission?: CandidateDataAdmission): Promise<void> => {
                if (side.handle === null || side.state !== 'prepared') return;
                checkCommit();
                side.state = 'commit_sent';
                try {
                  await side.handle.commit(dataAdmission);
                } catch (error) {
                  if (side === remote) {
                    side.state = errorCode(error) === 'stale_boot' ? 'boot_disappeared'
                      : errorCode(error) === 'admission_not_committed' ? 'prepared' : 'uncertain';
                  } else if (side.state === 'commit_sent') {
                    side.state = 'prepared';
                  }
                  throw error;
                }
                side.state = 'committed';
                checkPrepare(true);
                if (abortRequested) throw admissionSignal.reason ?? new Error('worker admission was aborted');
              };
              try {
                const candidate = candidatePolicy;
                if (candidate) {
                  const commitPolicy = async () => {
                    checkCommit();
                    let policy: CandidateDataAdmission;
                    try {
                      policy = candidate.prepared ?? snapshotJsonGraph(await buildDataPolicy(candidate.snapshot)) as unknown as typeof policy;
                      // Leave room for the signed command envelope in the ingress body budget.
                      if (Buffer.byteLength(JSON.stringify({admission:candidate.set, dataAdmission:policy})) > DEFAULT_INGRESS_SUPERVISION_BODY_BYTES - 1024) throw new Error('candidate admission policy is too large');
                    } catch (cause) {
                      try { await abortSide(remote); }
                      catch (abortError) {
                        throw new MasterIngressControllerError('outcome_unknown', 'candidate admission abort was not confirmed', { cause: new AggregateError([cause, abortError]) });
                      }
                      throw new MasterIngressControllerError('admission_not_committed', 'candidate admission policy could not be prepared', { cause });
                    }
                    checkCommit();
                    const previous = confirmedRouteRequirements;
                    if (protectedRoutes(previous) !== protectedRoutes(policy.routeRequirements)) {
                      pendingRouteProtections = { identity: admissionSetIdentity(candidate.set), publication: beginRouteProtectionPublication(), previous, next: policy.routeRequirements };
                    }
                    try {
                      await commitSide(remote, policy);
                      resolveCandidateRouteProtections(candidate.set, 'committed');
                    } catch (error) {
                      if (remote.state === 'committed') resolveCandidateRouteProtections(candidate.set, 'committed');
                      if (remote.state === 'prepared' || remote.state === 'aborted') resolveCandidateRouteProtections(candidate.set, 'not_committed');
                      throw error;
                    }
                  };
                  if (releasePolicyQueue !== null) await commitPolicy();
                  else await enqueueDataPublication(commitPolicy);
                } else await commitSide(remote);
                await commitSide(local);
                checkCommit();
                if (ingressBootRecoveryGate.isActive()) {
                  resources.admission!.clear();
                  committedAdmission = [];
                  syncPluginControlAdmission();
                  throw new Error('ingress boot recovery gate activated during admission commit');
                }
                await trackRememberedServing(workers, admissionSignal);
                throwIfPublicationCancelled(admissionSignal);
                if (controlState.isReady) await resources.workerFactory!.markCommitted(workers.map(({ process }) => process));
                committedAdmission = workers;
                if (workers.length === options.workerCount && !ingressBootRecoveryGate.isActive()) controlState.setAdmissionRecovering(false);
                syncPluginControlAdmission();
                finishHandle();
              } catch (error) {
                await abortPrepared().catch(() => undefined);
                for (const [process, snapshot] of previous) {
                  if (snapshot === undefined) servingSnapshots.delete(process);
                  else servingSnapshots.set(process, snapshot);
                }
                if (ingressBootRecoveryGate.isActive()) {
                  resources.admission!.clear();
                  committedAdmission = [];
                } else {
                  committedAdmission = previousAdmission;
                }
                syncPluginControlAdmission();
                throw error;
              } finally {
                if (releasePolicyQueue !== null) finishHandle();
              }
            };
            const prepared: PreparedWorkerAdmission = {
              commit() {
                commitPromise ??= runCommit().catch((error) => {
                  commitPromise = null;
                  throw error;
                });
                return commitPromise;
              },
              async abort() {
                abortRequested = true;
                try { await abortPrepared(); }
                finally { finishHandle(); }
              },
              async releaseRetiredAfterExitProof() {
                checkPrepare();
                if (remote.handle !== null && remote.state !== 'aborted') {
                  await remote.handle.releaseRetiredAfterExitProof();
                  checkPrepare();
                  if (resources.ingressController !== null && resources.workerFactory !== null
                    && resources.workerFactory.cleanupAuthenticatedOrphans !== undefined) {
                    const status = await resources.ingressController.status();
                    const cleanup = await resources.workerFactory.cleanupAuthenticatedOrphans(status.registry);
                    // The cleanup pass and the durable ledger both have to be clean;
                    // a successful descriptor pass alone never clears the gate.
                    controlState.recordOrphanCleanup(cleanup.exitUnknown.length > 0);
                    await refreshCandidateOccupancy();
                    if (!controlState.candidateOccupancyUnconfirmed && controlState.clearPublicationBlock()) publicationTasks.wake();
                  }
                }
              },
            };
            const handoffSource = remote.handle ?? local.handle;
            if (handoffSource?.handoffStatus !== undefined) {
              prepared.handoffStatus = () => handoffSource.handoffStatus!();
            }
            return prepared;
          } catch (error) {
            await abortPrepared().catch(() => undefined);
            finishHandle();
            throw error;
          } finally {
            operationSettled = true;
            if (local.state !== 'prepared' && remote.state !== 'prepared') finishHandle();
          }
        })();
        const compatible = operation as Promise<PreparedWorkerAdmission> & {
          commit: () => Promise<void>;
          abort: () => Promise<void>;
          handoffStatus?: () => Promise<import('../config-publication/coordinator-types').WorkerHandoffStatus | null>;
        };
        compatible.commit = () => operation.then((prepared) => prepared.commit());
        compatible.abort = async () => {
          abortRequested = true;
          void abortPrepared().catch(() => undefined);
          try { await operation; } catch { /* prepare failure is reported by the operation */ }
          try { await abortPrepared(); }
          finally { finishHandle(); }
        };
        compatible.handoffStatus = async () => {
          const prepared = await operation;
          if (prepared.handoffStatus === undefined) throw new Error('admission handoff status is unavailable');
          return prepared.handoffStatus();
        };
        return compatible;
      },
      snapshot: () => committedAdmission,
      adoptCommitted(workers, remote) {
        assertIngressBootRecoveryGateOpen();
        resources.admission!.adoptCommitted(workers, remote);
        committedAdmission = workers;
      },
      clear() { committedAdmission = []; resources.admission!.clear(); syncPluginControlAdmission(); },
      acquire: resources.admission.acquire.bind(resources.admission),
    };
    const launchIdentityKey = ({ master_generation, worker_instance_id, worker_slot }: ConfigProcessIdentity): string =>
      `${master_generation}:${worker_instance_id}:${worker_slot}`;
    /**
     * Durable launch debt from the complete inventory (admitted, historical owners and
     * allocation-less startup launches included). Only fresh signed registry members are
     * legal occupancy; historical admitted facts are never released merely by being old.
     */
    const readCreationFacts = async (): Promise<{
      readonly trusted: boolean;
      readonly registry: import('../ingress').AdmissionRegistryStatus | null;
      readonly legal: number;
      readonly debt: readonly UnsettledWorkerLaunch[];
    }> => {
      const ingress = resources.ingressController;
      let registry: import('../ingress').AdmissionRegistryStatus | null = null;
      let trusted = false;
      if (ingress !== null) {
        try {
          registry = (await ingress.status()).registry;
          trusted = true;
        } catch {
          trusted = false;
        }
      }
      const legal = new Set<string>();
      if (registry !== null) for (const set of [registry.active, registry.prepared, ...registry.retired]) {
        for (const worker of set?.workers ?? []) {
          legal.add(launchIdentityKey(worker));
        }
      }
      const debt = (await resources.repository!.getWorkerLaunchInventory()).filter(entry => {
        if (entry.kind === 'reservation') return true;
        const key = launchIdentityKey(entry.launch.identity);
        return !legal.has(key) && !(trusted && entry.launch.capacity_reclaimed);
      });
      return { trusted, registry, legal: legal.size, debt };
    };
    const reclaimExitedCapacity = async (facts: Awaited<ReturnType<typeof readCreationFacts>>) => {
      const factory = resources.workerFactory;
      if (!facts.trusted || factory?.reclaimExitedWorkerLaunchCapacity === undefined) return facts;
      let attempted = false;
      for (const entry of facts.debt) {
        if (entry.kind !== 'launch' || !entry.launch.admitted || !entry.launch.exited) continue;
        attempted = true;
        try { await factory.reclaimExitedWorkerLaunchCapacity(entry.launch); }
        catch (error) {
          if (classifyRecoveryError(error) === 'fatal' || hasFatalConfigRepositoryCause(error) === true) throw error;
          // A lost write response only counts if the next read confirms it.
        }
      }
      // Re-check membership and budget even if a previously absent worker becomes protected.
      return attempted ? readCreationFacts() : facts;
    };
    const settleCreationDebt = async (): Promise<Awaited<ReturnType<typeof readCreationFacts>>> => {
      let facts = await reclaimExitedCapacity(await readCreationFacts());
      if (facts.trusted && facts.debt.length > 0 && resources.workerFactory?.settleWorkerLaunchDebt !== undefined) {
        try {
          await resources.workerFactory.settleWorkerLaunchDebt(facts.registry!);
        } catch (error) {
          if (classifyRecoveryError(error) === 'fatal' || hasFatalConfigRepositoryCause(error) === true) throw error;
          // Unproven debt remains blocking below.
        }
        facts = await reclaimExitedCapacity(await readCreationFacts());
      }
      return facts;
    };
    /**
     * The single creation permit for both real forks. It runs in the existing
     * serialized queue: debt-only settlement first, then a fresh authority read.
     * Retained active/prepared/retired members count against the 2N budget, and
     * unproven debt always blocks. It never forks or terminates.
     */
    const ensureCreationPermitted = async (): Promise<CreationPermit> => {
      let facts: Awaited<ReturnType<typeof readCreationFacts>>;
      try { facts = await settleCreationDebt(); }
      catch (error) {
        // A failed evidence read leaves capacity closed. Fatal storage errors
        // retain their cause for the runtime failure handler.
        if (classifyRecoveryError(error) === 'fatal' || hasFatalConfigRepositoryCause(error) === true) throw error;
        return { allowed: false, error };
      }
      // Every final check runs on the same facts, including after debt settlement.
      if (!facts.trusted || facts.registry === null) {
        return { allowed: false, error: new Error('trusted ingress registry is unavailable for worker creation') };
      }
      if (facts.debt.length > 0) {
        return { allowed: false, error: new Error('durable worker launch debt is unsettled') };
      }
      // A new cohort starts only from one released serving generation: an in-flight
      // prepared admission or any unreleased retired member already owns budget.
      if (facts.registry.prepared !== null || facts.registry.retired.length > 0) {
        return { allowed: false, error: new Error('the previous worker cohort has not been released') };
      }
      if (facts.legal > options.workerCount) {
        return { allowed: false, error: new Error('legal worker occupancy exceeds one cohort') };
      }
      return { allowed: true };
    };
    /** Re-reads durable facts; a failed read stays blocking. */
    const refreshCandidateOccupancy = async (): Promise<boolean> => {
      try {
        const facts = await reclaimExitedCapacity(await readCreationFacts());
        const denied = (resources.ingressController !== null && !facts.trusted) || facts.debt.length > 0;
        controlState.recordCandidateOccupancy(controlState.orphanCleanupExitUnknown || denied);
      } catch {
        controlState.recordCandidateOccupancy(true);
      }
      return controlState.candidateOccupancyUnconfirmed;
    };
    const pruneServing = (): void => {
      for (const process of servingSnapshots.keys()) {
        if (!resources.workerFactory?.owns(process)) servingSnapshots.delete(process);
      }
      const current = resources.repository!.getSnapshot();
      const retained = new Set([
        `${current.revision}:${current.content_hash}:${catalog.hash}`,
        ...[...inflightSnapshots.keys()].map(snapshot => `${snapshot.revision}:${snapshot.content_hash}:${catalog.hash}`),
        ...[...servingSnapshots.values()].map((snapshot) =>
          `${snapshot.revision}:${snapshot.content_hash}:${catalog.hash}`),
      ]);
      // An uncertain handoff can still be prepared or retired at ingress even
      // after its caller returns. Its exact catalog is part of the cache key.
      retainIngressSnapshots();
      for (const key of retainedIngressSnapshots) retained.add(key);
      for (const key of admissionSnapshots.keys()) {
        if (!retained.has(key)) admissionSnapshots.delete(key);
      }
    };
    const withSnapshotRetention = async <Result>(
      operation: (pin: (snapshot: RepositorySnapshot) => void) => Promise<Result>,
      snapshot?: RepositorySnapshot,
    ): Promise<Result> => {
      const pinned: RepositorySnapshot[] = [];
      const pin = (value: RepositorySnapshot): void => {
        pinned.push(value);
        inflightSnapshots.set(value, (inflightSnapshots.get(value) ?? 0) + 1);
      };
      if (snapshot) pin(snapshot);
      try { return await operation(pin); }
      finally {
        for (const key of pinned) {
          const count = inflightSnapshots.get(key)! - 1;
          if (count === 0) inflightSnapshots.delete(key);
          else inflightSnapshots.set(key, count);
        }
        pruneServing();
        scheduleControlReconciliation();
      }
    };
    const runtimeEpoch = await resources.repository.getRuntimeEpoch?.() ?? 0;
    const runtimeWorkersDirectory = resolve(options.configDbPath, '..', 'runtime', runtimeEpoch === 0 ? 'workers' : `workers-${runtimeEpoch}`);
    if (runtimeEpoch !== 0) await mkdir(runtimeWorkersDirectory, { recursive: true, mode: 0o700 });
    const workerFactoryOptions = {
      onRequestLogOwnerEnd: endRequestLogOwner,
      ...workerFactoryBase,
      rootKey: material?.key ?? new Uint8Array(32),
      runtimeWorkersDirectory,
      retirementRepository: resources.repository,
      launchRepository: resources.repository,
       masterControlPort: options.masterControlPort,
      authority: {
        controller_epoch: supervisionState?.controller_epoch ?? 0,
        controller_id: supervisionState?.current_controller_id ?? '00000000-0000-4000-8000-000000000000',
      },
      ...(resources.ingressController === null ? {} : (() => {
        const rateLimitSession = resources.ingressController!.authenticatedRateLimitSession();
        if (rateLimitSession === null) {
          throw new MasterRuntimeError('startup_incomplete', 'ingress rate-limit session is not authenticated');
        }
        return { rateLimitSession };
      })()),
      ...(resources.ingressController !== null && typeof resources.ingressController.fenceAndStatus === 'function'
        ? { confirmOrphan: async () => resources.ingressController!.fenceAndStatus() }
        : {}),
    } satisfies SupervisedConfigWorkerFactoryOptions;
    resources.workerFactory = dependencies.createWorkerFactory(workerFactoryOptions);
    unsubscribeLogOwnerExit = resources.workerFactory.subscribeExit((process, evidence) => {
      // Exact factory exit evidence belongs to this process object, never a PID lookup or RPC failure.
      if (evidence.pid !== process.pid || !('bootNonce' in process) || typeof process.bootNonce !== 'string') {
        logger.warn('Request log exited worker identity unavailable');
        return;
      }
      endRequestLogOwner({ownerId:`${process.identity.worker_instance_id}:${process.bootNonce}`,
        endedAt:Date.now(), reason:'process_exit'});
    });
    if (hasControlPlugins && resources.ingressController !== null) {
      if (resources.workerFactory.lookupExactControlSession === undefined) {
        throw new MasterRuntimeError('startup_incomplete', 'plugin control worker lookup is unavailable');
      }
      resources.pluginControlBridge = createPluginControlInvocationProjector({
        ingress: resources.ingressController,
        factory: { lookupExactControlSession: (identity) => resources.workerFactory!.lookupExactControlSession!(identity) },
        repository: {
          getSnapshot: () => resources.repository!.getSnapshot(),
          getServingSnapshot: (process) => servingSnapshots.get(process) ?? null,
        },
        pluginControlHost: resources.pluginControl!,
        catalog: { hash: catalog.hash, records: () => catalog.records?.() ?? [] },
      });
      const unsubscribeIngress = typeof resources.ingressController.subscribeEligibilityChange === 'function'
        ? resources.ingressController.subscribeEligibilityChange(syncPluginControlAdmission)
        : () => undefined;
      const unsubscribeFactory = typeof resources.workerFactory.subscribeEligibilityChange === 'function'
        ? resources.workerFactory.subscribeEligibilityChange(syncPluginControlAdmission)
        : () => undefined;
      const unsubscribeUnavailable = resources.workerFactory.subscribeUnavailable((process) => {
        // A retired worker losing control must not revoke the replacement admission.
        if (!trackedAdmission.snapshot().some((worker) => worker.process === process)) return;
        controlState.setAdmissionRecovering(true);
        syncPluginControlAdmission();
        recoveryRunner?.wake();
      });
      let unsubscribed = false;
      resources.pluginControlSubscriptions = () => {
        if (unsubscribed) return;
        unsubscribed = true;
        unsubscribeIngress();
        unsubscribeFactory();
        unsubscribeUnavailable();
      };
      syncPluginControlAdmission();
    }
    let startupServing: readonly ServingConfigWorker[] | null = null;
    if (resources.ingressController !== null && resources.workerFactory.cleanupAuthenticatedOrphans !== undefined) {
      try {
        const registry = (await resources.ingressController.status()).registry;
        const cleanup = await resources.workerFactory.cleanupAuthenticatedOrphans(registry);
        // Settle before the first publication claim, which itself rejects launch debt.
        // Descriptor discovery alone is not inventory proof; re-read the durable ledger.
        controlState.recordOrphanCleanup(cleanup.exitUnknown.length > 0);
        await settleCreationDebt();
        await refreshCandidateOccupancy();
      } catch (error) {
        logger.warn({ error: serializeErrorChain(error) }, 'Authenticated orphan cleanup is retryable');
        controlState.recordOrphanCleanup(true);
        controlState.recordCandidateOccupancy(true);
      }
    } else {
      controlState.recordOrphanCleanup(false);
      // With no ingress cleanup authority, durable candidate attempts cannot be proven exited.
      await refreshCandidateOccupancy();
    }
    const remoteAdmission = resources.ingressController?.trustedActiveAdmission() ?? null;
    // An unfinished in-place ledger defers adoption to the publication recovery inside
    // runtime.start(): the workers may still hold a candidate slot instead of the target facts.
    const startupInPlace = await resources.repository!.getActiveInPlacePublication?.() ?? null;
    const coldStartBlocksOwner = (owner: ActiveConfigurationPublication | null): boolean => coldStart?.status === 'blocked'
      && owner !== null && owner.operation.mutation_id === interruptedAtStartup?.operation.mutation_id;
    // The control peer identity is pinned BEFORE any control plugin reconcile,
    // so no context can ever snapshot a placeholder instance. An adopted
    // admission's real published generation is authoritative and is never
    // guessed; otherwise this is the one and only generated generation.
    //
    // Ordering this depends on (no control-waits-worker / worker-waits-control
    // cycle): the master-control listener — including the peer WebSocket
    // authenticator, which uses the supervision identity/proof headers and no
    // Cookie — is bound earlier in this composition; control plugins are
    // reconciled below, before the coordinator starts any worker; and the peer
    // publication directory is served purely from this process's own adapter, so
    // a worker's bootstrap gate can always be satisfied by an already-ready
    // control publication without waiting for anything recursive.
    const masterGeneration = remoteAdmission?.master_generation ?? dependencies.createMasterGeneration();
    controlPeerFacts.masterGeneration = masterGeneration;
    installStorageRpc(masterGeneration);
    const executorMarker = process.argv.find(argument => argument.startsWith('--bungee-process-identity='))?.split('=')[1];
    if (executorMarker && journalRecovery) {
      await journalRecovery.register(controlIdentityFacts(), dependencies.context.pid, executorMarker, dependencies.executorLifetimeGuard ?? null);
    } else logger.warn('Durable plugin commands unavailable: exact executor identity marker is missing');
    await synchronizeControl();
    if (remoteAdmission !== null && startupInPlace === null) {
      const current = resources.repository.getSnapshot();
      const adoption = await resources.workerFactory.discoverAndAdopt(remoteAdmission);
      if (adoption.kind === 'adopted') {
        trackedAdmission.adoptCommitted(adoption.serving, remoteAdmission);
        startupServing = adoption.serving;
        const snapshotsReady = await trackRememberedServing(adoption.serving);
        await resources.workerFactory.markCommitted(adoption.serving.map(({ process }) => process));
        // Signed adoption of the active generation is legal serving; it may clear
        // launch debt that was unadmitted only because the previous master crashed
        // before persisting it. Descriptor cleanup debt never clears here.
        await refreshCandidateOccupancy();
        const recovery = await resources.repository.getCurrentRecovery?.() ?? null;
        const exactCurrent = isExactServingTarget(adoption.serving, adoption.serving, current,
          catalog.hash, options.workerCount, resources.workerFactory);
        if (recovery === null || recovery.state === 'succeeded' || exactCurrent) {
          await synchronizeControl();
        } else {
          const first = adoption.serving[0];
          const oldSnapshot = first === undefined || adoption.serving.some((worker) =>
            worker.revision !== first.revision || worker.content_hash !== first.content_hash
            || worker.plugin_catalog_hash !== first.plugin_catalog_hash)
            ? null
            : cachedSnapshot({ revision: first.revision,
              content_hash: first.content_hash, plugin_catalog_hash: first.plugin_catalog_hash });
          if (oldSnapshot === null) {
            throw new MasterRuntimeError('startup_incomplete', 'adopted admission has no verified historical snapshot');
          }
          await synchronizeControl();
        }
        syncPluginControlAdmission();
        controlState.setAdmissionRecovering(!snapshotsReady || !(remoteAdmission.revision === current.revision
          && remoteAdmission.content_hash === current.content_hash
          && remoteAdmission.plugin_catalog_hash === catalog.hash));
        } else if (adoption.kind === 'rejected') {
          throw new MasterRuntimeError('startup_incomplete', 'adopted worker master control port is missing or mismatched', adoption.issues);
      } else {
        controlState.setAdmissionRecovering(true);
      }
    }
    // Peer stop stays scoped to the authenticated peer's process subscription
    // and exact-exit re-verification, rather than a factory-wide subscription.
    const requireIngressLockBinding = async (): Promise<void> => {
      const generation = ingressBootRecoveryGate.generation;
      assertIngressBootRecoveryGateOpen();
      if (!await refreshIngressLockBinding() || controlState.isStopping) {
        throw new MasterIngressControllerError('control_recovering', 'ingress lock binding unavailable');
      }
      assertIngressBootRecoveryGeneration(generation);
    };
    const coordinatorRepository = resources.repository;
    const publicationRepository: ConfigPublicationRepository = wholeInstanceSupervised
      ? new Proxy(coordinatorRepository, {
        get(repository, property) {
          const method = Reflect.get(repository, property);
          if (typeof method !== 'function') return method;
          // Each of these writes may cause storage to freeze a proof for a new generation.
          if (property === 'freezePublicationRetirement' || property === 'beginDrainingRecovery') {
            return async (...args: unknown[]) => {
              await requireIngressLockBinding();
              return Reflect.apply(method, repository, args);
            };
          }
          return method.bind(repository);
        },
      }) : coordinatorRepository;
    const baseCoordinator = dependencies.createCoordinator({
      repository: publicationRepository,
      workerFactory: resources.workerFactory,
      workerCount: options.workerCount,
            clock: dependencies.clock,
      startupApplyTimeoutMs: options.startupApplyTimeoutMs,
      drainTimeoutMs: options.drainTimeoutMs,
      pluginCatalogHash: catalog.hash,
      admission: trackedAdmission,
      ensureCreationPermitted,
      masterGeneration,
      recoverActiveServingWorkers: async (active) => {
        const ingress = resources.ingressController;
        if (ingress === null) return null;
        assertIngressBootRecoveryGateOpen();
        const generation = ingressBootRecoveryGate.generation;
        const before = await ingress.status();
        const serving = before.registry.active;
        if (serving === null || serving.revision !== active.snapshot.revision
          || serving.content_hash !== active.snapshot.content_hash || serving.plugin_catalog_hash !== catalog.hash) return null;
        const adoption = await resources.workerFactory!.discoverAndAdopt(serving);
        if (adoption.kind !== 'adopted') return null;
        const after = await ingress.status();
        assertIngressBootRecoveryGeneration(generation);
        const membership = ({ active, prepared, retired }: typeof before.registry) => ({ active, prepared, retired });
        if (!canonicalJsonEquals(membership(before.registry), membership(after.registry))) return null;
        const retirement = await resources.repository!.getPublicationRetirement(active.operation.mutation_id);
        if (retirement === null) return null;
        const admission = await ingress.recoverActiveAdmission(serving, retirement.members.map(member => member.identity.worker_instance_id));
        trackedAdmission.adoptCommitted(adoption.serving, serving);
        startupServing = adoption.serving;
        await trackRememberedServing(adoption.serving);
        await resources.workerFactory!.markCommitted(adoption.serving.map(worker => worker.process));
        syncPluginControlAdmission();
        return {workers: adoption.serving, admission};
      },
      recoverPreviousServingWorkers: async (active) => {
        const ingress = resources.ingressController;
        if (ingress === null) return trackedAdmission.snapshot();
        const before = await ingress.status();
        const serving = before.registry.active;
        if (serving === null) return [];
        if (serving.revision === active.snapshot.revision && serving.content_hash === active.snapshot.content_hash) {
          throw new Error('target serving admission could not be authenticated for recovery');
        }
        const adoption = await resources.workerFactory!.discoverAndAdopt(serving);
        if (adoption.kind !== 'adopted') throw new Error('previous serving admission could not be authenticated');
        const after = await ingress.status();
        if (!canonicalJsonEquals(after.registry.active, serving)) throw new Error('previous serving admission changed');
        trackedAdmission.adoptCommitted(adoption.serving, serving);
        await trackRememberedServing(adoption.serving);
        return adoption.serving;
      },
      recoverRetiredWorkers: async (active) => {
        const retirement = await resources.repository!.getPublicationRetirement(active.operation.mutation_id);
        if (retirement === null) return [];
        const workers = await resources.workerFactory!.recoverRetiredWorkers?.(retirement) ?? [];
        await trackRememberedServing(workers);
        return workers;
      },
      confirmPreviousWorkersExited: async (replacements) => {
        assertIngressBootRecoveryGateOpen();
        const generation = ingressBootRecoveryGate.generation;
        const ingress = resources.ingressController;
        const factory = resources.workerFactory;
        if (ingress === null || factory?.confirmPreviousWorkersExited === undefined) return false;
        const status = await ingress.status();
        const active = status.registry.active;
        if (active === null || active.workers.length !== replacements.length
          || !replacements.every((worker) => active.revision === worker.revision
            && active.content_hash === worker.content_hash && active.plugin_catalog_hash === worker.plugin_catalog_hash
            && active.workers.some((member) => member.master_generation === worker.process.identity.master_generation
              && member.worker_instance_id === worker.process.identity.worker_instance_id
              && member.worker_slot === worker.process.identity.worker_slot && member.boot_nonce === worker.boot_nonce
              && member.private_port === worker.private_port))) return false;
        if (!await factory.confirmPreviousWorkersExited(status.registry, replacements)) return false;
        const fresh = await ingress.status();
        assertIngressBootRecoveryGeneration(generation);
        const membership = ({ active, prepared, retired }: typeof status.registry) => ({ active, prepared, retired });
        return canonicalJsonEquals(membership(fresh.registry), membership(status.registry));
      },
    });
    let recoveryRunner: ConfigurationRecoveryRunner | null = null;
    let activeUpdate: AbortController | null = null;
    const observeHeldOwner = (): void => {
      if (controlState.requestHeldOwnerObservation() === 'wake_now') void recoveryRunner?.wake(true);
    };
    const applyPublicationOutcome = (
      source: Parameters<MasterPublicationControlState['applyPublicationOutcome']>[1]['source'],
      outcome: MasterPublicationOutcome | null,
      hasActiveOwner: boolean,
    ): void => {
      const actions = controlState.applyPublicationOutcome(outcome, {
        source, hasActiveOwner, ingressBootRecovering: ingressBootRecoveryGate.isActive(),
        allowQueueWake: source === 'recovery' && typeof resources.repository!.claimPublicationTarget === 'function',
      });
      if (actions.observeHeldOwner) void recoveryRunner?.wake(true);
      if (actions.wakeRecovery) void recoveryRunner?.wake();
      if (actions.wakePublicationQueue) publicationTasks.wake();
      if (actions.fatalError !== null && controlState.hasStarted) runtime?.reportAsynchronousFailure(actions.fatalError);
    };
    const coordinator: MasterProcessCoordinator = {
      async recoverAndPublish(signal?: PublicationCancellationSignal) {
        return withSnapshotRetention(async (pin) => {
          assertIngressBootRecoveryGateOpen();
          // Candidate debt blocks a new fork, never an existing owner's exit/cleanup
          // proof: the base coordinator must be able to fence reservations and adopt
          // signed serving before the gate is re-read.
          const gateGeneration = ingressBootRecoveryGate.generation;
          throwIfPublicationCancelled(signal);
          // An in-place ledger that never reached `released` or `aborted` owns the recovery:
          // the worker processes are the serving batch, so recovery adopts and resumes them
          // instead of claiming a replacement publication.
          const inPlaceRepository = inPlaceLedgerRepository(resources.repository!);
          const inPlaceLedger = await inPlaceRepository?.getActiveInPlacePublication() ?? null;
          if (inPlaceLedger !== null) {
            const inPlaceActive = await resources.repository!.getActivePublication();
            const ingress = resources.ingressController;
            if (ingress === null || resources.workerFactory === null) {
              return { kind: 'outcome_unknown', fatal: false, code: 'control_recovering',
                error: new Error('in-place recovery requires an ingress controller and a worker factory'), serving: [], pending: [] };
            }
            if (inPlaceActive !== null) {
              pin(inPlaceActive.snapshot);
              await rememberSnapshot(inPlaceActive.snapshot, signal);
            }
            if (inPlaceLedger.state !== 'cutover_pending') {
              try { await requireDataControlReady(inPlaceActive?.snapshot ?? resources.repository!.getSnapshot()); }
              catch (error) {
                if (isPublicationCancelled(error)) throw error;
                return { kind: 'outcome_unknown', fatal: false, code: 'control_recovering', error,
                  serving: trackedAdmission.snapshot(), pending: [] };
              }
            }
            const guardedSignal = signal === undefined ? ingressBootRecoveryGate.signal
              : AbortSignal.any([signal, ingressBootRecoveryGate.signal]);
            const outcome = await recoverInPlacePublication({
              record: inPlaceLedger, active: inPlaceActive, repository: inPlaceRepository!,
              ingress: {
                status: () => ingress.status(),
                identity: () => ingress.attachedIngressIdentity(),
                recoverInPlaceAdmission: (expected, retiredLogical) => ingress.recoverInPlaceAdmission(expected, retiredLogical),
                abortPreparedAdmission: set => ingress.abortPreparedAdmission(set),
                releaseLogicalRetired: set => ingress.releaseLogicalRetired(set),
              },
              adoptWorkers: async (admission, allowPreparedCandidate) => {
                const adoption = await resources.workerFactory!.discoverAndAdopt(admission, { allowPreparedInPlaceCandidate: allowPreparedCandidate });
                return adoption.kind === 'adopted' ? adoption.serving : null;
              },
              onServingAdopted: async (workers, admission) => {
                trackedAdmission.adoptCommitted(workers, admission);
                startupServing = workers;
                await trackRememberedServing(workers, guardedSignal);
                await resources.workerFactory!.markCommitted(workers.map(({ process }) => process));
                syncPluginControlAdmission();
              },
              markDraining: async () => { await resources.repository!.markDraining(inPlaceLedger.mutation_id, dependencies.clock.now()); },
              clock: dependencies.clock, scheduler: publicationScheduler,
              drainTimeoutMs: resolvePublicationPolicy((inPlaceActive?.snapshot ?? resources.repository!.getSnapshot())
                .aggregate.logical_configuration.publication).drain_timeout_ms,
              signal: guardedSignal,
            });
            assertIngressBootRecoveryGeneration(gateGeneration);
            if (outcome.kind === 'converged' && outcome.operation === null && inPlaceActive === null) {
              throw new Error('in-place recovery converged without a durable operation');
            }
            const mapped: MasterPublicationOutcome = outcome.kind === 'converged'
              ? { kind: 'converged', http_status: 200, operation: outcome.operation ?? inPlaceActive!.operation, serving: outcome.serving }
              : outcome.kind === 'degraded'
                ? { kind: 'degraded', http_status: 202, error_code: 'replacement_convergence_failed', recovery_disposition: 'retryable',
                    failures: [], operation: outcome.operation, serving: outcome.serving }
                : { kind: 'outcome_unknown', fatal: false, code: 'control_recovering', error: outcome.error,
                    serving: 'serving' in outcome ? outcome.serving : [], pending: [] };
            applyPublicationOutcome('recovery', mapped, inPlaceActive !== null);
            return mapped;
          }
          let active: ActiveConfigurationPublication | null;
          try {
            active = await claimPublication();
          }
          catch (error) {
            const code = errorCode(error);
            if (terminalRecoveryCode(code)) {
              logger.error({ code, error: serializeErrorChain(error) }, 'Master recovery repository failure is terminal');
              throw error;
            }
            return { kind: 'outcome_unknown', fatal: false, code: 'recovery_replacements_failed', error, serving: [], pending: [] };
          }
          if (controlState.isStopping) return null;
          if (active !== null && coldStartBlocksOwner(active) && active.operation.target_worker_count !== options.workerCount) {
            // The old owner retains its original cohort size until proven release.
            return { kind: 'outcome_unknown', fatal: false, code: 'control_recovering',
              error: new Error('startup publication exit evidence remains incomplete'), serving: trackedAdmission.snapshot(), pending: [] };
          }
          if (active === null) {
            const current = await resources.repository!.getCurrentOperationState();
            const failed = currentControlReadinessFailure(current);
            const recovery = await resources.repository!.getCurrentRecovery?.() ?? null;
            if (failed !== null && recovery?.state !== 'succeeded'
              && !(recovery?.state === 'stopped' && recovery.final_reason_code === 'fatal_source_failure')) {
              return {
                kind: 'degraded', http_status: 202, error_code: 'control_readiness_failed',
                failures: [], operation: failed, serving: [], recovery_disposition: 'retryable',
              };
            }
          }
          if (active !== null) {
            pin(active.snapshot);
            throwIfPublicationCancelled(signal);
            await rememberSnapshot(active.snapshot, signal);
            try {
              throwIfPublicationCancelled(signal);
              await requireDataControlReady(active.snapshot);
              throwIfPublicationCancelled(signal);
            } catch (error) {
              if (isPublicationCancelled(error)) throw error;
              controlState.setAdmissionRecovering(true);
              const failure = await controlReadinessFailure(resources.repository!, active, [], error, dependencies.clock.now(), 'recover');
              applyPublicationOutcome('readiness', failure, true);
              return failure;
            }
          } else {
            throwIfPublicationCancelled(signal);
            const current = resources.repository!.getSnapshot();
            pin(current);
            await rememberSnapshot(current, signal);
          }
          throwIfPublicationCancelled(signal);
          const guardedSignal = signal === undefined
            ? ingressBootRecoveryGate.signal
            : AbortSignal.any([signal, ingressBootRecoveryGate.signal]);
          const outcome = await baseCoordinator.recoverAndPublish(guardedSignal, { deferLiveDrain: !controlState.hasStarted });
          if (outcome?.kind === 'outcome_unknown') applyPublicationOutcome('recovery', outcome, active !== null);
          await refreshCandidateOccupancy();
          if (outcome?.kind !== 'outcome_unknown') applyPublicationOutcome('recovery', outcome, active !== null);
          assertIngressBootRecoveryGeneration(gateGeneration);
          throwIfPublicationCancelled(signal);
          if (outcome !== null && active !== null) trackServing(outcome.serving, active.snapshot);
          return outcome;
        });
      },
      async startCurrent(snapshot, existingWorkers, retireWorkers = [], signal?: PublicationCancellationSignal,
        recoveryId?: string) {
        return withSnapshotRetention(async () => {
          assertIngressBootRecoveryGateOpen();
          const gateGeneration = ingressBootRecoveryGate.generation;
          throwIfPublicationCancelled(signal);
          // Global barrier, re-read every time: only the exact recovery currently being
          // executed may exclude itself, and an older stopped-unknown still blocks.
          const barrier = await resources.repository!.getPublicationRecoveryBarrier(recoveryId ?? null);
          if (barrier !== null) {
            const serving = trackedAdmission.snapshot();
            startupServing = serving;
            controlState.setAdmissionRecovering(true);
            if (serving.length === options.workerCount) {
              return { kind: 'startup_degraded' as const, http_status: 202 as const,
                error_code: 'old_worker_drain_failed' as const, recovery_disposition: 'retryable' as const,
                failures: [], serving };
            }
            return { kind: 'startup_failed' as const,
              failures: [{ slot: -1, code: 'early_exit' as const, detail: 'durable recovery is pending', recovery_disposition: 'retryable' as const }],
              serving };
          }
          throwIfPublicationCancelled(signal);
          await rememberSnapshot(snapshot, signal);
          try {
            throwIfPublicationCancelled(signal);
            await requireDataControlReady(snapshot);
            throwIfPublicationCancelled(signal);
          } catch (error) {
            const disposition = classifyControlError(error);
            if (isPublicationCancelled(error) || disposition === 'fatal' || hasFatalConfigRepositoryCause(error) === true) throw error;
            controlState.setAdmissionRecovering(true);
            logger.error({ error: serializeErrorChain(error), phase: 'start', revision: snapshot.revision },
              'Plugin control readiness failed before startup publication');
            const failure = {
              kind: 'startup_degraded' as const, http_status: 202 as const, error_code: 'control_readiness_failed' as const,
              failures: [], serving: existingWorkers ?? [], recovery_disposition: disposition,
            };
            return failure;
          }
          throwIfPublicationCancelled(signal);
          const guardedSignal = signal === undefined
            ? ingressBootRecoveryGate.signal
            : AbortSignal.any([signal, ingressBootRecoveryGate.signal]);
          const outcome = await baseCoordinator.startCurrent(snapshot, existingWorkers, retireWorkers, guardedSignal);
          assertIngressBootRecoveryGeneration(gateGeneration);
          throwIfPublicationCancelled(signal);
          if (outcome.kind === 'startup_ready' || outcome.kind === 'startup_degraded') startupServing = outcome.serving;
          trackServing(outcome.serving, snapshot);
          if (outcome.kind === 'startup_ready') controlState.setAdmissionRecovering(false);
          else if (outcome.kind === 'startup_degraded' && outcome.error_code === 'old_worker_drain_failed'
            && completeCurrentServing(outcome.serving, snapshot, catalog, options.workerCount)) controlState.setAdmissionRecovering(false);
          else controlState.setAdmissionRecovering(true);
          return outcome;
        }, snapshot);
      },
      async publish(active, oldWorkers, signal, updateSignal) {
        return withSnapshotRetention(async () => {
          await rememberSnapshot(active.snapshot);
          try {
            await requireDataControlReady(active.snapshot);
          } catch (error) {
            controlState.setAdmissionRecovering(true);
            const failure = await controlReadinessFailure(resources.repository!, active, oldWorkers, error, dependencies.clock.now(), 'publish');
            applyPublicationOutcome('readiness', failure, true);
            return failure;
          }
          const outcome = await baseCoordinator.publish(active, oldWorkers, signal, updateSignal);
          trackServing(outcome.serving, active.snapshot);
          applyPublicationOutcome('publication', outcome, true);
          return outcome;
        }, active.snapshot);
      },
    };
    const publicationTasks = new PublicationTaskManager({
      onWake: () => { activeUpdate?.abort('newer configuration target'); },
      publish: async (signal) => {
        if (controlState.isPublicationBlocked) return null;
        if (ingressBootRecoveryGate.isActive()) return null;
        let active: ActiveConfigurationPublication | null;
        try {
          active = await claimPublication();
        } catch (error) {
          if (errorCode(error) === 'recovery_in_progress') return null;
          if (terminalRecoveryCode(errorCode(error))) throw error;
          return { kind: 'outcome_unknown', fatal: false, code: 'recovery_replacements_failed',
            error, serving: trackedAdmission.snapshot(), pending: [] };
        }
        if (active === null || controlState.isStopping || ingressBootRecoveryGate.isActive()) return null;
        if (coldStartBlocksOwner(active)) return coordinator.recoverAndPublish(signal);
        const update = new AbortController();
        activeUpdate = update;
        try {
          return await coordinator.publish(active, trackedAdmission.snapshot(), signal, update.signal);
        } finally {
          if (activeUpdate === update) activeUpdate = null;
        }
      },
    });
    recoveryRunner = new ConfigurationRecoveryRunner({
      repository: resources.repository,
      publicationTasks,
      coordinator,
      admission: trackedAdmission,
      workerCount: options.workerCount,
      pluginCatalogHash: catalog.hash,
      now: dependencies.clock.now,
      scheduler: dependencies.configurationRecoveryScheduler,
      onRecovered: () => {
        if (controlState.clearPublicationBlock()) startLogCleanupIfReady();
      },
      onFatal: (error) => {
        if (!controlState.hasReachedReady) controlState.recordStartupRecoveryFailure(error);
        if (controlState.hasStarted) runtime?.reportAsynchronousFailure(new MasterRuntimeError('startup_incomplete', 'master recovery failed', error));
      },
    });
    let communicationStopped = false;
    let communicationWork: Promise<void> | null = null;
    const maintainCommunication = (): Promise<void> => {
      if (communicationStopped || !pluginStorageHealthy) return Promise.resolve();
      if (communicationWork !== null) return communicationWork;
      communicationWork = (async () => {
        try { await journalRecovery?.maintain(); }
        catch (error) { logger.warn({ error: serializeErrorChain(error) }, 'Plugin executor recovery maintenance failed'); }
        if (communicationStopped) return;
        const journalResult = await peerJournal?.maintain();
        const snapshotResult = await channelAdapterRef.current?.maintainSnapshots();
        if (journalResult?.failures.length || snapshotResult?.failures) logger.warn({ journal: journalResult?.failures, snapshot: snapshotResult?.failures }, 'Plugin communication maintenance failed');
      })().catch(error => { logger.warn({ error: serializeErrorChain(error) }, 'Plugin communication maintenance failed'); }).finally(() => { communicationWork = null; });
      return communicationWork;
    };
    const communicationTimer = setInterval(() => { void maintainCommunication(); }, 5_000);
    communicationTimer.unref?.();
    const healthNow = dependencies.runtimeHealthSampling?.now ?? (() => performance.now());
    type DataOutage = {
      unavailableSince: number | null;
      reported: boolean;
      attempts: number;
      blocked: boolean;
      nextRepairAt: number;
    };
    let dataOutage: DataOutage | null = null;
    let dataRepairQueued = false;
    const canRepairEmptyAdmission = (): boolean => {
      const ingress = resources.ingressController;
      const registry = ingress?.trustedAdmissionRegistryIfFresh();
      return controlState.isReady && controlState.isPublicationEligible && !controlState.isPublicationBlocked
        && !ingressBootRecoveryGate.isActive()
        && configurationStorageHealthy && pluginStorageHealthy && updateReadiness().management
        && (dependencies.runtimeRecovery === undefined || dependencies.runtimeRecovery.state === 'healthy')
        && prospectiveSnapshot === null && registry?.active === null && ingress?.isRecoveryReady?.() === true
        && trackedAdmission.snapshot().length === 0;
    };
    const fatalDataRepair = (cause: unknown): RecoveryTaskResult => ({
      kind: 'fatal',
      error: new MasterRuntimeError('repair_failed', 'data plane repair failed', {
        error: cause instanceof Error ? cause : new Error('fatal data plane repair outcome', { cause }),
      }),
    });
    const recoverEmptyAdmission = async (outage: DataOutage): Promise<RecoveryTaskResult> => {
      const signal = ingressBootRecoveryGate.signal;
      const attemptsBefore = outage.attempts;
      try {
        if (dataOutage !== outage || !canRepairEmptyAdmission()) return { kind: 'complete' };
        const repository = resources.repository!;
        const recovery = await repository.getCurrentRecovery();
        if ((recovery !== null && recovery.state !== 'succeeded')
          || await repository.getActivePublication() !== null
          || await repository.getPublicationRecoveryBarrier() !== null
          || await repository.getActiveInPlacePublication?.() != null) return { kind: 'complete' };
        const facts = await settleCreationDebt();
        if (!facts.trusted || facts.registry?.active !== null || facts.debt.length > 0 || signal.aborted
          || dataOutage !== outage || !canRepairEmptyAdmission()) return { kind: 'complete' };
        const snapshot = repository.getSnapshot();
        outage.attempts += 1;
        const outcome = await coordinator.startCurrent(snapshot, [], [], signal);
        const exactTarget = isExactServingTarget(trackedAdmission.snapshot(), outcome.serving, snapshot,
          catalog.hash, options.workerCount, resources.workerFactory!);
        const result = classifyStartupOutcome(outcome, exactTarget);
        if (result.kind === 'fatal') return fatalDataRepair(result.error);
        if (result.kind === 'success') return { kind: 'complete' };
        outage.blocked = result.kind === 'deterministic';
      } catch (error) {
        if (classifyRecoveryError(error) === 'fatal' || hasFatalConfigRepositoryCause(error) === true) return fatalDataRepair(error);
        if (outage.attempts === attemptsBefore && !signal.aborted) return { kind: 'retryable', error };
      }
      if (!signal.aborted) {
        logger.warn({
          reason_code: outage.blocked ? 'data_plane_repair_blocked'
            : outage.attempts >= MAX_DATA_PLANE_REPAIR_ATTEMPTS ? 'data_plane_repair_exhausted'
              : 'data_plane_repair_retryable',
          attempt_count: outage.attempts,
        }, 'Data plane repair did not restore admission');
      }
      return { kind: 'complete' };
    };
    const observeDataPlane = (now: number, { management, data }: DaemonRuntimeStatus['health']): void => {
      if (data) { dataOutage = null; return; }
      if (!management || !controlState.isReady || resources.ingressController === null) {
        if (dataOutage !== null) dataOutage.unavailableSince = null;
        return;
      }
      const outage = dataOutage ??= { unavailableSince: now, reported: false, attempts: 0, blocked: false, nextRepairAt: 0 };
      outage.unavailableSince ??= now;
      if (now - outage.unavailableSince < DATA_PLANE_OUTAGE_GRACE_MS) return;
      if (!outage.reported) {
        outage.reported = true;
        logger.warn({ reason_code: 'data_plane_unavailable', unavailable_ms: now - outage.unavailableSince },
          'Data plane unavailable while management is ready');
      }
      if (dataRepairQueued || outage.blocked || outage.attempts >= MAX_DATA_PLANE_REPAIR_ATTEMPTS
        || now < outage.nextRepairAt || !canRepairEmptyAdmission()) return;
      dataRepairQueued = true;
      void publicationTasks.enqueueRecovery(() => recoverEmptyAdmission(outage)).then(result => {
        if (controlState.isStopping) return;
        if (result.kind === 'fatal') {
          // Failure handling can stop and drain this queue.
          handleRuntimeFailure(result.error);
        } else if (result.kind === 'retryable') {
          logger.warn({ reason_code: 'data_plane_recovery_evidence_unavailable' }, 'Data plane recovery deferred');
        }
      }).finally(() => {
        outage.nextRepairAt = healthNow() + DATA_PLANE_RETRY_INTERVAL_MS;
        dataRepairQueued = false;
      });
    };
    let lastRecoveryObserveAt = 0;
    let lastObservedHealthy: boolean | null = null;
    const sampleRuntimeHealth = (): void => {
      if (communicationStopped || controlState.isStopping || !configurationStorageHealthy) return;
      startLogCleanupIfReady();
      const health = updateReadiness();
      const healthy = controlState.isReady && health.management && health.data
        && trackedAdmission.snapshot().length === options.workerCount;
      const now = healthNow();
      observeDataPlane(now, health);
      if (lastObservedHealthy !== healthy || now - lastRecoveryObserveAt >= 15_000) {
        lastObservedHealthy = healthy;
        lastRecoveryObserveAt = now;
        void dependencies.runtimeRecovery?.observe(resources.repository!, healthy)
          .catch((error) => {
            logger.warn({ error: serializeErrorChain(error) }, 'Runtime recovery health observation failed');
            if (error instanceof ConfigRepositoryError && error.code === 'schema_corrupt') {
              configurationStorageFailed();
            }
          });
      }
    };
    const stopHealthSampling = dependencies.runtimeHealthSampling?.subscribe(5_000, sampleRuntimeHealth) ?? (() => {
      const timer = setInterval(sampleRuntimeHealth, 5_000);
      timer.unref?.();
      return () => clearInterval(timer);
    })();
    let backgroundStopPromise: Promise<void> | null = null;
    const stopBackgroundTasks = (): Promise<void> => {
      dependencies.updates?.stopChecking();
      if (backgroundStopPromise !== null) return backgroundStopPromise;
      backgroundStopPromise = (async () => {
        const errors: unknown[] = [];
        communicationStopped = true;
        try { await stopControlReconciliation(); } catch (error) { errors.push(error); }
        clearInterval(communicationTimer);
        stopHealthSampling();
        await communicationWork;
        try { await recoveryRunner?.stop(); } catch (error) { errors.push(error); }
        const publicationStop = publicationTasks.stop();
        try { await publicationStop; } catch (error) { errors.push(error); }
        if (errors.length > 0) throw new AggregateError(errors, 'master background task shutdown failed');
      })();
      return backgroundStopPromise;
    };
    resources.stopBackgroundTasks = stopBackgroundTasks;
    await maintainCommunication();
    recoveredCallback = async (event = { kind: 'same_boot' }) => {
      if (event.kind === 'same_boot') {
        if (prospectiveSnapshot !== null) {
          // The controller can resolve a lost prepare or commit while this write owns the queue.
          void recoveryRunner?.wake();
          return Promise.resolve('complete');
        }
        if (wholeInstanceSupervised) await refreshIngressLockBinding();
        return (recoveryRunner?.wake() ?? Promise.resolve({ kind: 'complete' as const })).then((result) => result.kind);
      }
      return publicationTasks.enqueueRecovery(async () => {
        let generation: number | undefined;
        const clearOwnToken = (): void => {
          if (generation !== undefined && recoveryGateTokens.get(event.token) === generation) {
            recoveryGateTokens.delete(event.token);
          }
        };
        try {
          const ingress = resources.ingressController!;
          generation = recoveryGateTokens.get(event.token);
          if (generation === undefined || !ingressBootRecoveryGate.isCurrent(generation)) {
            clearOwnToken();
            return { kind: 'retryable' as const };
          }
          const fenced = await ingress.fenceAndStatus(event.token);
          const cleanup = await resources.workerFactory!.retireForIngressBootChange({
            registry: fenced,
            getFreshRegistry: async () => ingress.fenceAndStatus(event.token),
          });
          if (cleanup.kind !== 'cleaned') {
            return { kind: 'retryable' as const, error: new Error(`ingress boot worker cleanup is ${cleanup.kind}`) };
          }
          if (wholeInstanceSupervised) await refreshIngressLockBinding();
          ingressBootRecoveryGate.release(generation);
          clearOwnToken();
          return { kind: 'complete' as const };
        } catch (error) {
          if (generation !== undefined && !ingressBootRecoveryGate.isCurrent(generation)) clearOwnToken();
          return { kind: 'retryable' as const, error };
        }
      }).then((result) => result.kind === 'complete' ? 'complete' : result.kind === 'fatal' ? 'fatal' : 'retryable');
    };
    const storageHealth = () => ({ configurationStorageHealthy, pluginStorageHealthy });
    const mutationReadiness = () => controlState.mutationReadiness(storageHealth());
    const runtimePublicationAbort = new AbortController();
    const revokeRuntimePublication = (): void => {
      beginRouteProtectionPublication();
      pendingRouteProtections = null;
      controlState.revokePublicationEligibility();
      runtimePublicationAbort.abort('master runtime stopping');
    };
    const stopDataRecovery = (): void => {
      recoveryRunner?.stopAccepting();
      resources.ingressController?.stopRecovery?.();
      revokeRuntimePublication();
    };
    const stopAcceptingRecovery = (): void => {
      controlState.markStopping();
      resources.stats?.stopCleanup?.();
      controlReconciliationStopped = true;
      ingressBootRecoveryGate.cancel();
      stopDataRecovery();
    };
    freezeForRecovery = () => {
      stopAcceptingRecovery();
      communicationStopped = true;
      clearInterval(communicationTimer);
      stopHealthSampling();
    };
    const catalogRecords = catalog.records?.() ?? [];
    const pluginCatalogApi = createMasterPluginCatalogApi({
      catalog: { records: () => catalogRecords },
      readManagementSetup: name => resources.pluginControl!.readManagementSetup(name),
      runtimeStatus: (name, enabled) => {
        const registry = resources.ingressController?.trustedAdmissionRegistryIfFresh();
        const current = registry?.active ? cachedSnapshot(registry.active) : null;
        const serving = current?.aggregate.plugin_activations.some(value => value.plugin_name === name) ?? false;
        const record = catalogRecords.find(value => value.name === name)!;
        const controlReady = !record.controlPath || resources.pluginControl!.status(name) === 'ready';
        const retiring = registry?.retired.some(value => cachedSnapshot(value)?.aggregate.plugin_activations.some(activation => activation.plugin_name === name)) ?? false;
        return {ready:serving && controlReady,lifecycle:!enabled && (serving || retiring) ? 'draining' : !enabled ? 'stopped' : serving && controlReady ? 'ready' : resources.pluginControl!.status(name) === 'degraded' ? 'degraded' : 'pending',
          ...(routeProtections.get(name)?.length ? {blockedReason:'protected_routes_require_plugin'} : !enabled && retiring ? {blockedReason:'in_flight_requests'} : {})};
      },
    });
    const readKeyCollection = async (): Promise<readonly unknown[]> => {
        const values: unknown[] = [];
        for (const record of catalogRecords) {
          if (!record.manifest.contributes?.resourceExtensions?.some(entry => entry.resource === 'api-key')) continue;
          try { values.push(...await resources.pluginControl!.readResourceCollection(record.name,'api-key')); }
          catch (error) { if (errorCode(error) !== 'not_declared') throw error; }
        }
        return values;
    };
    const readKeyExtensions = async (keyId: string): Promise<readonly unknown[]> => {
        const registry = resources.ingressController?.trustedAdmissionRegistryIfFresh();
        const serving = registry?.active;
        const snapshot = serving ? cachedSnapshot(serving) : null;
        const activeNames = new Set(snapshot?.aggregate.plugin_activations.map(value => value.plugin_name) ?? []);
        return Promise.all(catalogRecords.flatMap(record => (record.manifest.contributes?.resourceExtensions ?? [])
          .filter(entry => entry.resource === 'api-key').map(async entry => {
            const active = activeNames.has(record.name);
            const ready = active && resources.pluginControl!.status(record.name) === 'ready';
            try {
              const value = await resources.pluginControl!.readResource(record.name, 'api-key', keyId);
              return {plugin:record.name,component:entry.component,path:entry.path,active,ready,...value,
                ...(!active ? {reason:'inactive'} : !ready ? {reason:'not_ready'} : {})};
            } catch {
              return {plugin:record.name,component:entry.component,path:entry.path,active,ready:false,value:null,reason:'state_unavailable'};
            }
          })));
    };
    const menuRepository = resources.repository;
    const matchAdmission = (set: AdmissionSet | null | undefined, workers: readonly ServingConfigWorker[]): boolean =>
      set != null && set.workers.length === options.workerCount && workers.length === options.workerCount
      && workers.every(worker => set.revision === worker.revision && set.content_hash === worker.content_hash
        && set.plugin_catalog_hash === worker.plugin_catalog_hash
        && set.workers.some(member => member.master_generation === worker.process.identity.master_generation
          && member.worker_instance_id === worker.process.identity.worker_instance_id
          && member.worker_slot === worker.process.identity.worker_slot && member.boot_nonce === worker.boot_nonce
          && member.private_port === worker.private_port));
    const publicationMember = (worker: ServingConfigWorker): PublicationServingMember => {
      const { process, boot_nonce, revision, content_hash, plugin_catalog_hash, private_port, publication } = worker;
      if (!boot_nonce || !process.kernelBootId) throw new Error('publication worker lifetime identity is incomplete');
      const held = process.lifetimeGuardFacts;
      const guard = held == null ? null : (({ held: _held, ...facts }) => facts)(held);
      return { identity: process.identity, boot_nonce, pid: process.pid, revision, content_hash,
        plugin_catalog_hash, private_port, publication, guard, kernel_boot_id: process.kernelBootId };
    };
    const onlineConfiguration = resources.ingressController !== null && baseCoordinator.publishPrepared !== undefined;
    const onlinePublicationBlockingReason = (): string | null => {
      const registry = onlineConfiguration ? resources.ingressController!.trustedAdmissionRegistryIfFresh() : null;
      return controlState.onlinePublicationBlockingReason({
        ...storageHealth(), ingressBootRecovering: ingressBootRecoveryGate.isActive(), onlineConfiguration,
        ingressRegistryFresh: registry !== null, admissionMatchesActive: matchAdmission(registry?.active, trackedAdmission.snapshot()),
        hasPreparedAdmission: registry?.prepared != null,
        hasRetiredAdmissions: (registry?.retired.length ?? 0) > 0 || (registry?.logical_retired?.length ?? 0) > 0,
      });
    };
    const publicationScheduler: PublicationScheduler = {
      schedule(delayMs, callback) {
        const handle = setTimeout(callback, delayMs);
        return { cancel: () => { clearTimeout(handle); } };
      },
    };
    /**
     * Decides whether the candidate may replace the serving version on the same worker
     * processes. Pure classification: it neither prepares nor commits anything.
     */
    const evaluateInPlaceCandidate = async (
      snapshot: RepositorySnapshot, oldWorkers: readonly ServingConfigWorker[],
    ): Promise<{ readonly drainTimeoutMs: number; readonly websocketMaxConnections: number | null;
      readonly websocketMaxMessageBytes: number; readonly requestLogCollectorEntry?: string } | null> => {
      if (oldWorkers.length !== options.workerCount || oldWorkers.length === 0) return null;
      const capable = oldWorkers.every(worker => worker.boot_nonce !== undefined && worker.boot_nonce.length > 0
        && worker.process.kernelBootId !== undefined && worker.process.kernelBootId.length > 0
        && worker.process.prepareVersion !== undefined && worker.process.promoteVersion !== undefined
        && worker.process.sealVersion !== undefined && worker.process.abortPreparedVersion !== undefined);
      if (!capable) return null;
      const freshActive = resources.ingressController?.trustedAdmissionRegistryIfFresh()?.active ?? null;
      if (freshActive === null || !matchAdmission(freshActive, oldWorkers)) return null;
      const repoCurrent = resources.repository!.getSnapshot();
      const currentSnapshot = cachedSnapshot(freshActive)
        ?? (repoCurrent.revision === freshActive.revision && repoCurrent.content_hash === freshActive.content_hash
          ? repoCurrent : null);
      if (currentSnapshot === null) return null;
      let currentDataPolicyHash: Sha256Digest;
      let candidateDataPolicyHash: Sha256Digest;
      try {
        if (durableState !== undefined) {
          currentDataPolicyHash = hashConfigurationContent(await buildDataPolicy(currentSnapshot));
          candidateDataPolicyHash = hashConfigurationContent(await buildDataPolicy(snapshot));
        } else {
          currentDataPolicyHash = hashConfigurationContent(null);
          candidateDataPolicyHash = hashConfigurationContent(null);
        }
      } catch { return null; }
      const eligibility = classifyHotSwapEligibility(currentSnapshot, snapshot, {
        currentCatalogHash: catalog.hash, candidateCatalogHash: catalog.hash,
        currentDataPolicyHash, candidateDataPolicyHash, pluginUpdatePolicies: catalog.configUpdatePolicies?.()
          ?? new Map(catalogRecords.map(record => [record.name, record.manifest.configUpdate ?? 'static'] as const)),
      });
      if (!eligibility.eligible) return null;
      const source = (requestLogCollectors.length > 0 || durableState !== undefined) && oldWorkers[0] !== undefined
        ? await servingSnapshotFor(oldWorkers[0]) : null;
      if (requestLogCollectors.length > 0 && source === null) return null;
      const activeCollectors = requestLogCollectors.filter(record =>
        source?.aggregate.plugin_activations.some(activation => activation.plugin_name === record.name));
      if (activeCollectors.length > 1) return null;
      const collector = activeCollectors[0];
      if (collector !== undefined && !collector.ingressPath) return null;
      const logical = snapshot.aggregate.logical_configuration;
      return {
        drainTimeoutMs: resolvePublicationPolicy(logical.publication).drain_timeout_ms,
        websocketMaxConnections: logical.websocket_max_connections === undefined ? DEFAULT_WEBSOCKET_MAX_CONNECTIONS : logical.websocket_max_connections,
        websocketMaxMessageBytes: logical.websocket_max_message_bytes ?? DEFAULT_WEBSOCKET_MAX_MESSAGE_BYTES,
        ...(collector?.ingressPath === undefined ? {} : { requestLogCollectorEntry: collector.ingressPath }),
      };
    };
    const pluginControlRoute = (request: Request) => {
      const match = /^\/api\/plugins\/([^/]+)\/control(\/.*)?$/.exec(new URL(request.url).pathname);
      const record = catalogRecords.find(value => value.name === match?.[1]);
      const path = match?.[2] ?? '/';
      const declaration = record?.manifest.contributes?.api?.find(value => {
        const pattern = value.path.split('/').map(segment => segment.startsWith(':') ? '[^/]+' : segment).join('/');
        return new RegExp('^'+pattern+'$').test(path) && value.methods.includes(request.method as 'GET');
      });
      return { record, capability: declaration?.methodCapabilities?.[request.method] ?? declaration?.capability ?? null };
    };
    const readUpstreams = () => runtimeUpstreams({
      activeAdmission: () => resources.ingressController?.trustedActiveAdmissionIfFresh() ?? null,
      lookupExactSession: (identity) => resources.workerFactory?.lookupExactControlSession?.(identity) ?? null,
      now: dependencies.clock.now,
      stopSignal: controlState.isPublicationEligible ? runtimePublicationAbort.signal : AbortSignal.abort('runtime unavailable'),
    });
    controlApi = createConfigControlApi({
      updates: dependencies.updates,
      repository: resources.repository,
      coldStart,
      retirementDeadline: (bootId, deadlineNs) => {
        if (bootId !== runtimeClockId) return null;
        return Number((BigInt(deadlineNs) > kernelMonotonicNowNs() ? BigInt(deadlineNs) - kernelMonotonicNowNs() : 0n) / 1_000_000n);
      },
      runtimeHealth: () => ({observed_at: dependencies.clock.now(),component_recovery: dependencies.runtimeRecovery ? [{
        component: dependencies.runtimeRecovery.reason === 'config_storage' ? 'config_storage' as const : 'plugin_state' as const,
        state:dependencies.runtimeRecovery.state,reason_code:dependencies.runtimeRecovery.reason,
        attempt_count:dependencies.runtimeRecovery.budget?.tickets ?? null,max_attempts:2,
        next_retry_at:dependencies.runtimeRecovery.remainingRetryMs() === null ? null
          : dependencies.clock.now() + dependencies.runtimeRecovery.remainingRetryMs()!,
      }] : [],dependencies: [
        {component:'config_storage',state:configurationStorageHealthy ? 'ready' as const : 'unavailable' as const,fresh:true,observed_at:dependencies.clock.now()},
        {component:'plugin_state',state:pluginStorageHealthy ? 'ready' as const : 'unavailable' as const,fresh:true,observed_at:dependencies.clock.now()},
        {component:'ingress',state:resources.ingressController?.trustedAdmissionRegistryIfFresh() ? 'ready' as const : 'unavailable' as const,
          fresh:!!resources.ingressController?.trustedAdmissionRegistryIfFresh(),observed_at:dependencies.clock.now()},
      ]}),
      managementAuth,
      pluginDependencies,
      managementProviderMetadata: name => ({name,...(catalog.records?.() ?? []).find(value=>value.name===name)?.manifest.management}),
      resourceCollection: readKeyCollection,
      resourceExtensions: readKeyExtensions,
      async dispatchAuthorization(snapshot, entryId, targets, mode, canGrant) {
        const { logical_configuration: {routes}, plugin_activations } = snapshot.aggregate;
        const entry = routes.find(route => route.id === entryId);
        if (targets.some(id => !routes.some(route => route.id === id)) || (entryId && !entry)) {
          return Response.json({error:'invalid_references'}, {status:422});
        }
        const activeNames = new Set(plugin_activations.map(activation => activation.plugin_name));
        if (mode === 'grant') {
          const declared = new Set((entry?.plugins ?? []).flatMap(binding => {
            const schema = compileOptions.pluginSchemas.get(binding.name);
            return binding.enabled && activeNames.has(binding.name) && schema
              ? declaredDispatchTargets(binding.options ?? {}, schema).filter(target => target.type === 'route').map(target => target.id) : [];
          }));
          if (targets.some(id => !declared.has(id))) return Response.json({error:'dispatch_target_not_declared'}, {status:422});
        }
        await refreshRouteProtections();
        const protectors = (id: string) => [...routeProtections].filter(([, ids]) => ids.includes(id)).map(([name]) => name);
        const control = (name: string) => {
          const handle = resources.pluginControl!.get(name);
          return activeNames.has(name) && handle?.status === 'ready' && !handle.lifetime.signal.aborted ? handle.control : undefined;
        };
        if (mode === 'read') {
          return Response.json({revision:snapshot.revision, canGrant, entryProtected:protectors(entryId).length > 0,
            targets:await Promise.all(targets.map(async routeId => {
              const plugins = protectors(routeId);
              const states = await Promise.all(plugins.map(async name => {
                const owner = control(name);
                const state = await owner?.readInternalDispatchAuthorization?.(entryId, routeId);
                return {authorized:state?.authorized === true && state.published, pending:state?.published === false,
                  grantable:!!owner?.grantInternalDispatch};
              }));
              return {routeId, path:routes.find(route => route.id === routeId)!.path, protected:plugins.length > 0, plugins,
                authorized:states.every(state => state.authorized), publicationPending:states.some(state => state.pending),
                grantable:plugins.length > 0 && states.every(state => state.authorized || state.grantable)};
            }))});
        }
        const byOwner = new Map<string, string[]>();
        for (const id of targets) {
          const names = protectors(id);
          if (!names.length) return Response.json({error:'dispatch_protection_changed'}, {status:409});
          for (const name of names) {
            if (!control(name)) return Response.json({error:'plugin_unavailable'}, {status:503});
            if (!control(name)?.grantInternalDispatch) return Response.json({error:'dispatch_authorization_unsupported'}, {status:422});
            const ids = byOwner.get(name) ?? [];
            ids.push(id); byOwner.set(name, ids);
          }
        }
        const active = resources.ingressController?.trustedActiveAdmissionIfFresh();
        if (!active || active.revision !== snapshot.revision || active.content_hash !== snapshot.content_hash) {
          return Response.json({error:'configuration_publication_pending', activeRevision:active?.revision ?? null,
            committedRevision:snapshot.revision}, {status:503});
        }
        for (const [name, ids] of byOwner) {
          try {
            const outcome = await control(name)?.grantInternalDispatch?.(entryId, ids);
            if (!outcome?.published) return Response.json({error:'policy_publication_pending', persisted:!!outcome, published:false}, {status:503});
          } catch (error) {
            if (error instanceof Error && error.message === 'invalid_references') return Response.json({error:'invalid_references'}, {status:422});
            return Response.json({error:'plugin_unavailable'}, {status:503});
          }
        }
        return Response.json({granted:targets, published:true, revision:snapshot.revision});
      },
      guardDataTransition,
      pluginCapability: request => pluginControlRoute(request).capability,
      validateManagementTransition: (request, active, next) => validateManagementTransition(
        request, active, next, managementAuth, resources.pluginControl!,
      ),
      guardManagementTransition: async (request, active, next, setup) => {
        const protectedChange = await validateManagementTransition(request, active, next, managementAuth, resources.pluginControl!);
        if (protectedChange) return protectedChange;
        const before = managementAuth.selected(active), after = managementAuth.selected(next);
        if (before === after || !after) return null;
        if (!setup) return Response.json({error:'management_setup_required'},{status:422});
        try {
          const provider = resources.pluginControl!.get(after)?.control.management;
          if (!provider) throw new Error('provider_unavailable');
          await stateCall.run(`management-bootstrap:${after}`, () => provider.bootstrap(setup));
          if (!await provider.hasIdentity()) throw new Error('provider_unavailable');
          return null;
        } catch (error) {
          const code = errorCode(error);
          if (code && ['invalid_credentials', 'invalid_input', 'invalid_username', 'invalid_password', 'password_confirmation', 'validation_error'].includes(code)) return Response.json({error:code},{status:422});
          if (code && ['initialization_required', 'already_initialized', 'username_exists', 'version_conflict'].includes(code)) return Response.json({error:code},{status:409});
          return Response.json({error:'management_setup_failed'},{status:503});
        }
      },
      admission: trackedAdmission,
      workerCount: options.workerCount,
      clock: dependencies.clock,
      resolveAuthToken: dependencies.resolveAuthToken,
      parseAggregate: (value) => parseNormalizeCompileAggregate(value, compileOptions),
      publicationTasks,
      serializeConfiguration: onlineConfiguration ? (operation) => publicationTasks.serializeConfiguration(operation) : undefined,
      prepareConfiguration: onlineConfiguration ? async (snapshot, mutationId, requestSignal, commit) => {
        const unavailable = (reason: string) => Response.json({ error: 'control_recovering', reason }, { status: 503 });
        const reason = onlinePublicationBlockingReason();
        if (reason !== null) return unavailable(reason);
        const ingress = resources.ingressController!;
        const oldWorkers = trackedAdmission.snapshot();
        if (await resources.repository!.getActivePublication() !== null) return unavailable('active_publication_in_progress');
        const inPlaceRepository = inPlaceLedgerRepository(resources.repository!);
        if (inPlaceRepository !== null && await inPlaceRepository.getActiveInPlacePublication() !== null) {
          return unavailable('active_publication_in_progress');
        }
        const preflightAbort = new AbortController();
        const abortPreflight = () => preflightAbort.abort(requestSignal.reason);
        requestSignal.addEventListener('abort', abortPreflight, { once: true });
        if (requestSignal.aborted) abortPreflight();
        const signal = AbortSignal.any([runtimePublicationAbort.signal, ingressBootRecoveryGate.signal, preflightAbort.signal]);
        const retired = oldWorkers.map(worker => {
          const { kernel_boot_id, ...member } = publicationMember(worker);
          return { ...member, drain_id: randomUUID(), deadline_boot_id: kernel_boot_id, start_deadline_ns: null };
        });
        let acknowledge!: (result: CommitConfigurationResult) => void;
        const acknowledged = new Promise<CommitConfigurationResult>(resolve => { acknowledge = resolve; });
        let durable = false;
        const work = (async (): Promise<CommitConfigurationResult | Response> => {
          let result: CommitConfigurationResult | Response | undefined;
          let commitError: unknown;
          type InPlaceCandidate = Awaited<ReturnType<typeof evaluateInPlaceCandidate>>;
          /** Runs the in-place state machine and maps its outcome onto the shared commit result. */
          const runInPlaceCandidate = async (candidate: NonNullable<InPlaceCandidate>): Promise<MasterPublicationOutcome | null> => {
            let releasePolicyQueue: (() => void) | undefined;
            try {
              let preparedPolicy: CandidateDataAdmission | undefined;
              let activePolicyVersion: number | undefined;
              if (durableState !== undefined) {
                releasePolicyQueue = await acquireDataPublication();
                activePolicyVersion = (await ingress.status()).dataAdmission?.version;
                preparedPolicy = snapshotJsonGraph(await buildDataPolicy(snapshot)) as unknown as CandidateDataAdmission;
                if (activePolicyVersion === undefined) throw new Error('active admission policy version is unavailable');
                prospectivePolicy = { input: preparedPolicy, activeVersion: activePolicyVersion };
              }
              const candidateWorkers = oldWorkers.map(worker => Object.freeze({
                ...worker, ...(worker.boot_nonce === undefined ? {} : { boot_nonce: worker.boot_nonce }),
                revision: snapshot.revision, content_hash: snapshot.content_hash, plugin_catalog_hash: catalog.hash }));
              const preparedIngress = await ingress.prepareInPlace({
                workers: candidateWorkers, signal, handoffTimeoutMs: candidate.drainTimeoutMs,
                websocketMaxConnections: candidate.websocketMaxConnections,
                websocketMaxMessageBytes: candidate.websocketMaxMessageBytes, requestLogCollectorEntry: candidate.requestLogCollectorEntry,
                preparedPolicy,
              });
              const outcome = await runInPlacePublication({
                mutationId, snapshot, aggregate: snapshot.aggregate,
                activatedPluginNames: snapshot.aggregate.plugin_activations.map(value => value.plugin_name),
                workers: oldWorkers, preparedIngress,
                repository: inPlaceRepository!, clock: dependencies.clock,
                scheduler: publicationScheduler, drainTimeoutMs: candidate.drainTimeoutMs, signal,
                dataAdmission: preparedPolicy,
                markDraining: async () => { await resources.repository!.markDraining(mutationId, dependencies.clock.now()); },
                commit: async (publication: PreparedInPlaceConfigurationPublication) => {
                  requestSignal.removeEventListener('abort', abortPreflight);
                  try {
                    result = await commit(publication, signal, async () => {
                      if (preparedPolicy !== undefined
                        && !canonicalJsonEquals(preparedPolicy, await buildDataPolicy(snapshot))) return false;
                      if (!await refreshIngressLockBinding()) return false;
                      const { registry: fresh, dataAdmission } = await ingress.status();
                      return matchAdmission(fresh.active, oldWorkers) && fresh.prepared !== null
                        && admissionSetIdentity(fresh.prepared) === admissionSetIdentity(preparedIngress.admission)
                        && fresh.retired.length === 0 && (fresh.logical_retired?.length ?? 0) === 0
                        && (preparedPolicy === undefined || dataAdmission?.version === activePolicyVersion)
                        && oldWorkers.every(worker => resources.workerFactory!.owns(worker.process));
                    });
                    if (result instanceof Response || (result.kind !== 'committed' && result.kind !== 'duplicate')) return false;
                    const active = await resources.repository!.getActivePublication();
                    if (active?.operation.mutation_id !== mutationId || active.snapshot.revision !== snapshot.revision
                      || active.snapshot.content_hash !== snapshot.content_hash || !active.operation.prepare_started) return false;
                    const ledger = await inPlaceRepository!.getInPlacePublication(mutationId);
                    if (ledger === null || ledger.state !== 'cutover_pending') return false;
                    durable = true;
                    prospectiveCommitted = true;
                    acknowledge(result);
                    return true;
                  } catch (error) {
                    logger.error({ error: serializeErrorChain(error), mutationId, revision: snapshot.revision },
                      'In-place configuration commit failed');
                    commitError = error;
                    return false;
                  }
                },
                onCutoverConfirmed: (promoted, candidateAdmission) => {
                  trackedAdmission.adoptCommitted(promoted, candidateAdmission);
                  trackServing(promoted, snapshot);
                  syncPluginControlAdmission();
                },
              });
              if (outcome.kind === 'preflight_failed') return null;
              if (outcome.kind === 'converged') {
                if (outcome.operation === null) throw new Error('in-place publication converged without a durable operation');
                return { kind: 'converged', http_status: 200, operation: outcome.operation, serving: outcome.serving };
              }
              if (outcome.kind === 'degraded') {
                return { kind: 'degraded', http_status: 202, error_code: 'replacement_convergence_failed',
                  recovery_disposition: 'retryable', failures: [], operation: outcome.operation, serving: outcome.serving };
              }
              return { kind: 'outcome_unknown', fatal: false, code: 'control_recovering',
                error: outcome.error, serving: outcome.serving, pending: [] };
            } finally {
              prospectivePolicy = null;
              releasePolicyQueue?.();
            }
          };
          prospectiveSnapshot = snapshot;
          for (const name of activeControlNames(snapshot, catalog)) if (prospectiveOnly(name)) prospectiveControls.add(name);
          try {
            const outcome = await withSnapshotRetention(async () => {
              try { await requireDataControlReady(snapshot, true); }
              catch (error) {
                logger.warn({error:serializeErrorChain(error),mutationId}, 'Candidate control preflight failed');
                return null;
              }
              const inPlace = inPlaceRepository === null ? null : await evaluateInPlaceCandidate(snapshot, oldWorkers);
              if (inPlace !== null) return await runInPlaceCandidate(inPlace);
              return baseCoordinator.publishPrepared!(snapshot, mutationId, oldWorkers, async workers => {
                requestSignal.removeEventListener('abort', abortPreflight);
                try {
                  const members = workers.map(publicationMember);
                  result = await commit({ pluginCatalogHash: catalog.hash, workers: members, retired }, signal, async () => {
                    const policy = prospectivePolicy;
                    if (policy && !canonicalJsonEquals(policy.input, await buildDataPolicy(snapshot))) return false;
                    if (!await refreshIngressLockBinding()) return false;
                    const { registry: fresh, dataAdmission } = await ingress.status();
                    return matchAdmission(fresh.active, oldWorkers) && matchAdmission(fresh.prepared, workers)
                      && fresh.retired.length === 0 && (policy === null || dataAdmission?.version === policy.activeVersion)
                      && workers.every(worker => resources.workerFactory!.owns(worker.process));
                  });
                  if (result instanceof Response || (result.kind !== 'committed' && result.kind !== 'duplicate')) return null;
                  const active = await resources.repository!.getActivePublication();
                  if (active?.operation.mutation_id !== mutationId || active.snapshot.revision !== snapshot.revision
                    || active.snapshot.content_hash !== snapshot.content_hash || !active.operation.prepare_started) return null;
                  if (result.kind === 'duplicate') {
                    const authority = await resources.repository!.getPublicationServingSet(mutationId, 0);
                    if (authority?.workers.length !== members.length || !members.every(member => authority.workers.some(saved =>
                      saved.identity.worker_instance_id === member.identity.worker_instance_id && saved.boot_nonce === member.boot_nonce
                      && saved.private_port === member.private_port))) return null;
                  }
                  durable = true;
                  prospectiveCommitted = true;
                  acknowledge(result);
                  return active;
                } catch (error) {
                  logger.error({ error: serializeErrorChain(error), mutationId, revision: snapshot.revision },
                    'Prepared configuration commit failed');
                  commitError = error;
                  return null;
                }
              }, signal);
            }, snapshot);
            const committed = result !== undefined && !(result instanceof Response)
              && (result.kind === 'committed' || result.kind === 'duplicate');
            if (outcome !== null && (outcome.kind === 'outcome_unknown' || 'operation' in outcome)) {
              applyPublicationOutcome('prepared', outcome, true);
            } else if (committed || (commitError !== undefined
              && (!(commitError instanceof ConfigRepositoryError) || commitError.code === 'result_unknown'))) {
              // A durable owner can exist even if the storage response was lost.
              controlState.blockPublication();
              observeHeldOwner();
            }
            if (commitError !== undefined && !committed) throw commitError;
            if (result !== undefined) return result;
            if (outcome !== null && outcome.kind !== 'startup_ready') {
              logger.warn({ mutationId, outcome: outcome.kind, ...(outcome.kind === 'startup_failed' ? { failures: outcome.failures } : {}) },
                'Candidate configuration was not ready for publication');
            }
            return Response.json({ error: 'control_readiness_failed' }, { status: 503 });
          } catch (error) {
            if (!durable && isPublicationCancelled(error)) return unavailable('publication_cancelled');
            if (error !== commitError) {
              logger.error({ error: serializeErrorChain(error), mutationId, revision: snapshot.revision }, 'Prepared configuration publication failed');
            }
            if (durable) {
              controlState.blockPublication();
              observeHeldOwner();
            }
            throw error;
          } finally {
            requestSignal.removeEventListener('abort', abortPreflight);
            prospectivePolicy = null;
            try { if (!durable) await reconcileControl(); }
            finally {
              prospectiveControls.clear();
              prospectiveCommitted = false;
              prospectiveSnapshot = null;
              scheduleControlReconciliation();
            }
          }
        })();
        publicationTasks.retainConfiguration(work);
        return Promise.race([work, acknowledged]);
      } : undefined,
      pluginControlApi: resources.pluginControl === null ? undefined : {
        handle: (request, subject) => {
          const { record, capability } = pluginControlRoute(request);
          if (record && prospectiveOnly(record.name)) {
            return Promise.resolve(Response.json({ error: 'plugin_control_unavailable' }, { status: 503 }));
          }
          if (record?.ingressPath && capability && !['GET', 'HEAD', 'OPTIONS'].includes(request.method)) {
            return enqueueDataPublication(async () => {
              if (request.signal.aborted || !await managementAuth.recheck(request)) return Response.json({ error: 'unauthorized' }, { status: 401 });
              const fresh = managementAuth.identity(request)?.subject;
              if (!fresh || fresh.id !== subject?.id || fresh.provider !== subject.provider
                || !await managementAuth.authorized(request, capability)) return Response.json({ error: 'forbidden' }, { status: 403 });
              if (!resources.repository!.getSnapshot().aggregate.plugin_activations.some(value => value.plugin_name === record.name)) {
                return Response.json({ error: 'plugin_inactive' }, { status: 503 });
              }
              managementAuth.validateWrite(request);
              return resources.pluginControl!.api.handle(request, fresh);
            });
          }
          return resources.pluginControl!.api.handle(request, subject);
        },
      },
      pluginCatalogApi,
      menuApi: createMenuApi({ repository: {
        getMenuLayout: () => {
          if (!menuRepository.getMenuLayout) return Promise.reject(new Error('menu storage unavailable'));
          return menuRepository.getMenuLayout();
        },
        putMenuLayout: (...args) => {
          if (!menuRepository.putMenuLayout) return Promise.reject(new Error('menu storage unavailable'));
          return menuRepository.putMenuLayout(...args);
        },
      }, catalog: { records: () => catalogRecords } }),
      pluginControlPreflight: resources.pluginControl === null || onlineConfiguration ? undefined : {
        controlNames: new Set((catalog.records?.() ?? [])
          .filter(({ manifest }) => manifest.control !== undefined)
          .map(({ name }) => name)),
        managementNames: new Set((catalog.records?.() ?? [])
          .filter(({ manifest }) => manifest.management !== undefined)
          .map(({ name }) => name)),
        status: (name) => resources.pluginControl!.status(name),
        activate: (name) => resources.pluginControl!.activate(name),
        deactivate: async (name) => {
          await resources.pluginControl!.deactivate(name);
          await reconcileControl();
        },
      },
      isMutationReady: mutationReadiness,
      publicationBlockingReason: onlinePublicationBlockingReason,
      requestManualRecovery: (recoveryId, sourceMutationId, expectedRevision) => {
        if (recoveryRunner === null) return Promise.reject(new Error('configuration recovery runner is unavailable'));
        return recoveryRunner.requestManualRecovery(recoveryId, sourceMutationId, expectedRevision);
      },
      isCleanupRecoveryReady: () => controlState.isCleanupRecoveryReady({
        ...storageHealth(), ingressRegistryFresh: !!resources.ingressController?.trustedAdmissionRegistryIfFresh(),
      }),
      requestCleanupRecovery: async (requestId,mutationId,revision) => {
        const accepted = await resources.repository!.requestPublicationRetirementRetry(requestId,mutationId,revision,dependencies.clock.now());
        void publicationTasks.enqueueRecovery(async () => {
          const outcome = await coordinator.recoverAndPublish();
          if (outcome?.kind === 'outcome_unknown') return {kind:'retryable',error:outcome.error};
          return {kind:'complete'};
        });
        return accepted;
      },
      isRecoveryReady: () => controlState.isRecoveryReady({
        ...storageHealth(), ingressRecoveryReady: resources.ingressController?.isRecoveryReady() === true,
      }),
      runtimePublicationEvidence: (owner) => {
        const ingress = resources.ingressController;
        const trusted = ingress?.trustedActiveAdmissionIfFresh?.() ?? null;
        const servingCount = trusted?.workers.length ?? (ingress?.trustedAdmissionRegistryIfFresh() ? 0 : null);
        const mismatch = (owner != null && owner.plugin_catalog_hash !== catalog.hash)
          || (trusted !== null && trusted.plugin_catalog_hash !== catalog.hash);
        const countMismatch = owner != null && coldStartBlocksOwner(owner) && owner.operation.target_worker_count !== options.workerCount;
        const blockingReason = countMismatch ? 'worker_count_mismatch_restart_required' : mismatch ? 'plugin_catalog_mismatch'
          : trusted === null && coldStartBlocksOwner(owner ?? null) ? coldStartSnapshot(coldStart)?.reason_code ?? 'cold_start_recovery_blocked'
          : null;
        const tracked = trackedAdmission.snapshot();
        const target = resources.repository!.getSnapshot();
        if (trusted === null) return { serving_complete: false, serving_revision: null,
          serving_worker_count: servingCount, blocking_reason: blockingReason };
        const unmatched = [...tracked];
        const identitiesMatch = trusted.workers.every((remote) => {
          const index = unmatched.findIndex((worker) => worker.process.slot === remote.worker_slot
            && worker.process.identity.worker_slot === remote.worker_slot
            && worker.process.identity.master_generation === remote.master_generation
            && worker.process.identity.worker_instance_id === remote.worker_instance_id
            && worker.boot_nonce === remote.boot_nonce
            && worker.private_port === remote.private_port);
          if (index < 0) return false;
          unmatched.splice(index, 1);
          return true;
        }) && unmatched.length === 0;
        const evidenceMatches = identitiesMatch && tracked.every((worker) => worker.revision === trusted.revision
          && worker.content_hash === trusted.content_hash && worker.plugin_catalog_hash === trusted.plugin_catalog_hash);
        const servingRevision = evidenceMatches ? trusted.revision : null;
        return {
          serving_complete: evidenceMatches && trusted.revision === target.revision
            && trusted.content_hash === target.content_hash
            && trusted.plugin_catalog_hash === catalog.hash
            && isExactServingTarget(tracked, tracked, target, catalog.hash, options.workerCount, resources.workerFactory!),
          serving_revision: servingRevision,
          serving_worker_count: servingCount,
          blocking_reason: blockingReason,
        };
      },
      statsApi: resources.stats === null ? undefined : {
        matches: path => resources.stats!.matches(path),
        handle: request => {
          if (request.method === 'POST' && logCleanupMethod(new URL(request.url).pathname) === 'POST') {
            startLogCleanupIfReady();
            if (!logCleanupReady) return Promise.resolve(Response.json({ error: 'observability_unavailable' }, { status: 503 }));
          }
          return resources.stats!.handle(request);
        },
      },
      onConfigurationCommitted: async (snapshot) => {
        resources.stats?.configureLogging?.(snapshot.aggregate.logical_configuration.logging);
        if (prospectiveSnapshot === null) await reconcileControl();
      },
      runtimeUpstreams: readUpstreams,
      streamUpstreams: createRuntimeUpstreamStream(readUpstreams, runtimePublicationAbort.signal),
    });
    masterUIHandler = createMasterUIHandler({
      catalog: { get: (name) => catalogRecords.find((record) => record.name === name) },
      getRepositorySnapshot: () => resources.repository!.getSnapshot(),
    });
    let requestShutdown: () => Promise<void> = () => Promise.reject(new MasterRuntimeError(
      'invalid_state', 'master shutdown coordinator is unavailable',
    ));
    daemonControl = daemonBootstrap === null ? null : createDaemonShutdownHandler({
      updates: dependencies.updates,
      status: () => ({
        running_version: CORE_HOST_VERSION,
        management_host: options.managementHost,
        management_port: resources.listener?.port ?? options.managementPort,
        proxy_host: options.host,
        proxy_port: options.port,
        health: updateReadiness(),
      }),
      metadata: () => daemonMetadata!,
      isReady: () => handlerReady,
      onShutdownRequested: () => { dependencies.updates?.cancel(); return requestShutdown(); },
      onShutdownError: (error) => logger.error({ error: serializeErrorChain(error) }, 'Daemon shutdown failed'),
    });
    const instanceLocks = [...resources.locks];
    const handleRuntimeFailure = (error: Error): void => {
      logger.error({error:serializeErrorChain(error)}, 'Master runtime failed');
      if (isDataRepairFailure(error) && configurationStorageHealthy && pluginStorageHealthy
        && resources.stats?.healthy?.() !== false) {
        controlState.markDataPlaneFatal();
        ingressBootRecoveryGate.activate();
        stopDataRecovery();
        void publicationTasks.stop().catch(failure => logger.error({error:serializeErrorChain(failure)}, 'Data publication stop failed'));
        return;
      }
      if (dependencies.runtimeRecovery !== undefined) {
        void requestComponentRecovery('runtime_failure').catch(failure => logger.error({error:serializeErrorChain(failure)}, 'Runtime recovery stopped'));
        return;
      }
      stopAcceptingRecovery();
      controlState.recordStartupRecoveryFailure(error);
      if (controlState.hasStarted) void publicShutdown().catch(() => undefined);
    };
    const baseRuntime = dependencies.createRuntime({
      onFailure: handleRuntimeFailure,
      workerCount: options.workerCount,
      expectedPluginCatalogHash: catalog.hash,
            repository: resources.repository,
      coordinator,
      publicationTasks,
      admission: trackedAdmission,
      publicListener: resources.listener!,
      controlListener: resources.controlListener!,
      workerPool: resources.workerFactory,
      cleanupWorkersAfterStartupFailure: (disposition) => {
        if (resources.workerFactory === null) return;
        return cleanupWorkersAfterStartupFailure(resources.workerFactory, disposition);
      },
      stopAcceptingRecovery,
      alwaysClose: async () => {
        const failures: unknown[] = [];
        for (const close of [() => resources.pluginPeer?.dispose(), () => peerJournal?.close(),
          () => pluginState.close(), () => resources.closeRequestLogOwners?.(), () => resources.stats?.close()]) {
          try { await close(); } catch (error) { failures.push(error); }
        }
        if (failures.length) throw new AggregateError(failures, 'master storage resources did not close');
      },
      ingressBootRecoveryGate,
      onWorkerUnavailable: (process) => {
        if (!trackedAdmission.snapshot().some((worker) => worker.process === process)) return;
        controlState.setAdmissionRecovering(true);
        syncPluginControlAdmission();
        if (!ingressBootRecoveryGate.isActive()) recoveryRunner?.wake();
      },
      startupServing: () => startupServing,
      canReconcileStartup: () => startupServing !== null,
      ancillary: {
        beforeCleanup: stopBackgroundTasks,
        async cleanupAfterStartupFailure() {
          if (resources.ingressController === null) {
            recordStartupFailureDisposition(NO_INGRESS_STARTUP_FAILURE_DISPOSITION);
            return NO_INGRESS_STARTUP_FAILURE_DISPOSITION;
          }
          const disposition = await resources.ingressController.cleanupAfterStartupFailure();
          recordStartupFailureDisposition(disposition);
          return disposition;
        },
        async closeForNormalShutdown() {
          const errors: unknown[] = [];
          try { if (resources.ingressController !== null) await resources.ingressController.shutdownDataPlane(); }
          catch (error) { errors.push(error); }
          if (errors.length > 0) throw new AggregateError(errors, 'master ancillary shutdown failed');
        },
      },
      allowReadOnlyRecovery: () => controlState.admissionRecovering && startupServing === null
        && resources.ingressController?.hasTrustedActiveAdmission() === true,
      pluginControlBridge: resources.pluginControlBridge ?? undefined,
      pluginControlSubscriptions: resources.pluginControlSubscriptions ?? undefined,
      pluginControl: resources.pluginControl ?? undefined,
      instanceLock: {
        async release() {
          const errors: unknown[] = [];
          for (const lock of [...instanceLocks].reverse()) {
            try { await lock.release(); } catch (error) { errors.push(error); }
          }
          if (errors.length > 0) throw new AggregateError(errors, 'master instance lock release failed');
        },
      },
    });
    runtimeLifecycle = {
      async start() { await baseRuntime.start(); },
      reportAsynchronousFailure(error) {
        baseRuntime.reportAsynchronousFailure(error);
      },
      async shutdown() {
        stopAcceptingRecovery();
        resources.listener?.stopAccepting?.();
        const errors: unknown[] = [];
        const startupCleanup = daemonBootstrap === null ? !controlState.hasReachedReady : !handlerReady && !diskPublished;
        if (startupCleanup && baseRuntime.shutdownAfterStartupFailure === undefined && resources.ingressController !== null) {
          try { await resources.ingressController.disconnect(); } catch (error) { errors.push(error); }
        }
        try {
          if (startupCleanup && baseRuntime.shutdownAfterStartupFailure !== undefined) {
            await baseRuntime.shutdownAfterStartupFailure();
          } else {
            await baseRuntime.shutdown();
          }
        } catch (error) { errors.push(error); }
        if (errors.length > 0) throw new AggregateError(errors, 'master shutdown failed');
      },
    };

    const armDaemon = async (): Promise<void> => {
      if (daemonBootstrap === null) return;
      if (shutdownRequested) throw new MasterRuntimeError('startup_cancelled', 'master shutdown started before daemon arming');
      if (supervisionState === null || supervisionState.instance_id.length === 0) {
        throw new MasterRuntimeError('startup_incomplete', 'authoritative daemon instance is unavailable');
      }
       const port = resources.controlListener?.port;
       if (port === null || port === undefined || port !== options.masterControlPort) {
         throw new MasterRuntimeError('listener_port_unavailable', 'master control listener did not expose its bound address');
      }
      const armed: DaemonMetadataV1 = {
        ...daemonBootstrap.metadata,
        state: 'armed',
        pid: daemonBootstrap.pid,
        instance_id: supervisionState.instance_id,
         management_host: '127.0.0.1',
        management_port: port,
      };
      daemonMetadata = armed;
      handlerReady = true;
      const transitionPromise = Promise.resolve().then(() => daemonBootstrap.store.transition(daemonBootstrap.metadataPath, {
        expectedBootNonce: daemonBootstrap.bootNonce,
        expectedState: 'starting',
        expectedShutdownSecret: daemonBootstrap.shutdownSecret,
        next: armed,
      }, daemonBootstrap.store.file)).then((confirmed) => {
        if (confirmed.state !== 'armed' || confirmed.pid !== armed.pid
          || confirmed.instance_id !== armed.instance_id || confirmed.management_host !== armed.management_host
          || confirmed.management_port !== armed.management_port) {
          throw new MasterRuntimeError('startup_incomplete', 'daemon armed transition could not be confirmed');
        }
      });
      daemonArmPromise = transitionPromise;
      try {
        await transitionPromise;
        diskPublished = true;
        if (shutdownRequested) throw new MasterRuntimeError('startup_cancelled', 'master shutdown started during daemon arming');
      } catch (error) {
        if (!(error instanceof MasterRuntimeError) || error.code !== 'startup_cancelled') {
          handlerReady = false;
          diskPublished = false;
          daemonMetadata = daemonBootstrap.metadata;
        }
        throw error;
      }
    };

    const markDaemonStopping = async (): Promise<void> => {
      if (daemonBootstrap === null || !diskPublished || daemonMetadata?.state !== 'armed') return;
      const armed = daemonMetadata as Extract<DaemonMetadataV1, { readonly state: 'armed' }>;
      const stopping: DaemonMetadataV1 = { ...armed, state: 'stopping' };
      daemonMetadata = stopping;
      const confirmed = await daemonBootstrap.store.transition(daemonBootstrap.metadataPath, {
        expectedBootNonce: daemonBootstrap.bootNonce,
        expectedState: 'armed',
        expectedShutdownSecret: daemonBootstrap.shutdownSecret,
        next: stopping,
      }, daemonBootstrap.store.file);
      if (confirmed.state !== 'stopping' || confirmed.pid !== stopping.pid
        || confirmed.instance_id !== stopping.instance_id || confirmed.management_host !== stopping.management_host
        || confirmed.management_port !== stopping.management_port) {
        throw new MasterRuntimeError('cleanup_failed', 'daemon stopping transition could not be confirmed');
      }
      daemonMetadata = confirmed;
    };

    const coordinateShutdown = (): Promise<void> => {
      if (shutdownCoordinatorPromise !== null) return shutdownCoordinatorPromise;
      dependencies.runtimeRecovery?.dispose();
      const shutdownStartedAt = performance.now();
      let runtimeShutdown: Promise<void>;
      try {
        runtimeShutdown = runtimeLifecycle!.shutdown();
      } catch (error) {
        runtimeShutdown = Promise.reject(error);
      }
      shutdownRequested = true;
      const stopping = daemonBootstrap !== null && (handlerReady || diskPublished)
        ? (daemonArmPromise ?? Promise.resolve()).then(() => diskPublished ? markDaemonStopping() : undefined)
        : Promise.resolve();
      shutdownCoordinatorPromise = (async () => {
        const [runtimeResult, stoppingResult] = await Promise.allSettled([runtimeShutdown, stopping]);
        const errors: unknown[] = [];
        if (runtimeResult.status === 'rejected') errors.push(runtimeResult.reason);
        if (stoppingResult.status === 'rejected') {
          recordShutdownFailure('daemon_metadata_stopping', { elapsedMs: shutdownElapsedMs(shutdownStartedAt) }, stoppingResult.reason);
          logger.error({ error: serializeErrorChain(stoppingResult.reason) }, 'Daemon stopping transition failed');
          errors.push(stoppingResult.reason);
        }
        if (errors.length > 0) throw new AggregateError(errors, 'master shutdown failed');
        if (daemonBootstrap !== null && diskPublished && daemonMetadata?.state === 'stopping') {
          const cleanupStartedAt = performance.now();
          try {
            const deleted = await daemonBootstrap.store.deleteForMaster(daemonBootstrap.metadataPath, {
              bootNonce: daemonBootstrap.bootNonce,
              shutdownSecret: daemonBootstrap.shutdownSecret,
              pid: daemonBootstrap.pid,
            }, daemonBootstrap.store.file);
            if (!deleted) throw new MasterRuntimeError('cleanup_failed', 'daemon metadata cleanup was not confirmed');
            daemonMetadata = null;
          } catch (error) {
            recordShutdownFailure('daemon_metadata_cleanup', { elapsedMs: shutdownElapsedMs(cleanupStartedAt) }, error);
            logger.error({ error: serializeErrorChain(error) }, 'Daemon metadata cleanup failed');
            throw error;
          }
        }
      })();
      return shutdownCoordinatorPromise;
    };
    let publicShutdown: () => Promise<void> = coordinateShutdown;
    runtime = {
      start: () => runtimeLifecycle!.start(),
      reportAsynchronousFailure: (error) => runtimeLifecycle!.reportAsynchronousFailure(error),
      shutdown: () => publicShutdown(),
    };
    requestShutdown = () => publicShutdown();
    shutdownForRecovery = coordinateShutdown;

    resources.listener.ready?.();
    await runtime.start();
    if (dependencies.runtimeRecovery !== undefined && dependencies.runtimeRecovery.state !== 'healthy') {
      throw new ComponentRecoveryStopped(dependencies.runtimeRecovery.reason ?? 'startup_failure');
    }
    controlState.markStarted();
    await recoveryRunner.start();
    if (controlState.startupRecoveryFailure !== null) throw controlState.startupRecoveryFailure;
    await publishDataState().catch(error => logger.warn({error:serializeErrorChain(error)}, 'Runtime policy publication degraded'));
    if (dependencies.runtimeRecovery !== undefined && dependencies.runtimeRecovery.state !== 'healthy') {
      throw new ComponentRecoveryStopped(dependencies.runtimeRecovery.reason ?? 'startup_failure');
    }
    controlState.markPublicationEligible();
    publicationTasks.wake();
    await resources.workerFactory.markCommitted(trackedAdmission.snapshot().map(({ process }) => process));
    syncPluginControlAdmission();
    if (controlState.markReady()) void recoveryRunner.wake(true);
    const signals = dependencies.installSignalHandlers({ shutdown: coordinateShutdown });
    publicShutdown = signals.shutdown;
    requestShutdown = signals.shutdown;
    await armDaemon();
    startLogCleanupIfReady();
    const baseHandle = {
      shutdownForUpdate: coordinateShutdown,
      updateReadiness,
      runtime,
      shutdown: signals.shutdown,
      removeSignalHandlers: signals.remove,
    };
    return resources.ingressController === null ? baseHandle : {
      ...baseHandle,
      dataPort: resources.ingressController.publicPort,
       managementPort: resources.listener?.port ?? null,
       masterControlPort: resources.controlListener?.port ?? null,
      ingressControlPort: resources.ingressController.controlPort,
    };
  } catch (error) {
    // A daemon launcher polls for the armed record and cleans up after an exited child,
    // so a failed daemon start must reject and exit instead of keeping a stopped master alive.
    if (dependencies.runtimeRecovery !== undefined && daemonBootstrap === null) {
      if (!(error instanceof ComponentRecoveryStopped)) {
        logger.error({error:serializeErrorChain(error)},'Master startup fault entered controlled recovery');
        try { await requestComponentRecovery('startup_failure'); }
        catch (failure) { logger.error({error:serializeErrorChain(failure)},'Master startup recovery remained unconfirmed'); }
      }
      const stoppedRuntime: MasterProcessRuntime = {
        async start() {},
        reportAsynchronousFailure() {},
        async shutdown() {
          const errors = await cleanupConstruction(resources);
          dependencies.runtimeRecovery!.dispose();
          if (errors.length) throw new AggregateError(errors,'stopped master cleanup unconfirmed');
        },
      };
      if (resources.listener === null) {
        const options = dependencies.readOptions();
        resources.listener = dependencies.createManagementListener({profile:'management',hostname:options.managementHost,
          port:options.managementPort,shutdownTimeoutMs:options.shutdownTimeoutMs,
          controlApi:{handle:async () => Response.json({error:'runtime_stopped'},{status:503})},
          health: () => ({live:true,management:false,data:false,degraded:true})});
        resources.listener.start(); resources.listener.ready?.();
      }
      dependencies.runtimeRecovery.stop(dependencies.runtimeRecovery.reason ?? 'startup_failure');
      const signals = dependencies.installSignalHandlers(stoppedRuntime);
      return {runtime:stoppedRuntime,managementPort:resources.listener.port,shutdown:signals.shutdown,removeSignalHandlers:signals.remove};
    }
    resources.ingressController?.stopRecovery?.();
    dependencies.runtimeRecovery?.dispose();
    const cleanupErrors = runtime === null
      ? await cleanupConstruction(resources)
      : await runtime.shutdown().then(() => [], (cleanupError) => [cleanupError]);
    if (cleanupErrors.length > 0) {
      throw new AggregateError([error, ...cleanupErrors], 'master process startup failed');
    }
    throw error;
  }
}
