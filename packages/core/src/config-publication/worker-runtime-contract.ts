import type { AppConfig, ConfigurationAggregate, Sha256Digest } from '@jeffusion/bungee-types';
import type { ServingVersionSlotReclaimOutcome, ServingVersionSlotSnapshot } from '../config-worker/serving-version-slots';
import type { PluginRuntimeOrchestratorStatusReport } from '../plugin-runtime-orchestrator';
import type {
  ConfigApplyFailedMessage,
  ConfigProcessIdentity,
  ConfigReadyMessage,
  StartWorkerCommand,
  WorkerDrainedMessage,
  WorkerDrainStartedMessage,
  WorkerDrainFailedMessage,
} from './types';

export interface ConfigWorkerLifecycle<ServingHandle> {
  /**
   * `signal` aborts when the runtime shuts down. Initialization that observes it
   * settles early; the caller still awaits the real settle, never a race.
   */
  start(config: AppConfig, command: StartWorkerCommand, signal?: AbortSignal): Promise<{
    readonly handle: ServingHandle;
    readonly private_port: number;
    readonly plugin_runtime_generation: number;
    readonly plugin_status: PluginRuntimeOrchestratorStatusReport;
  }>;
  stop(handle: ServingHandle): Promise<void>;
  stopAccepting(handle: ServingHandle, drainTimeoutMs?: number): Promise<void>;
  drain(handle: ServingHandle): Promise<void>;
  forceStop?(handle: ServingHandle): Promise<void>;
}

export class ConfigWorkerLifecycleReadinessError extends Error {
  constructor(readonly failedPlugins: readonly string[]) {
    super('required plugins are not serving');
    this.name = 'ConfigWorkerLifecycleReadinessError';
  }
}

/**
 * Startup failed AND the owned cleanup that follows it did not complete. The
 * runtime must propagate this instead of translating it into an apply failure,
 * otherwise a fulfilled apply would hide an unreleased worker.
 */
export class ConfigWorkerLifecycleCleanupError extends Error {
  constructor(readonly stage: 'start' | 'stop', cause: unknown) {
    super('config worker startup cleanup failed', { cause });
    this.name = 'ConfigWorkerLifecycleCleanupError';
  }
}

export type ConfigWorkerRuntimeErrorCode =
  | 'invalid_message'
  | 'unsupported_message'
  | 'invalid_state'
  | 'shutdown';

export class ConfigWorkerRuntimeError extends Error {
  readonly name = 'ConfigWorkerRuntimeError';

  constructor(
    readonly code: ConfigWorkerRuntimeErrorCode,
    message: string,
    readonly cause?: unknown,
  ) {
    super(message, { cause });
  }
}

export type ConfigWorkerRuntimeMessage =
  | ConfigReadyMessage
  | ConfigApplyFailedMessage
  | WorkerDrainStartedMessage
  | WorkerDrainFailedMessage
  | WorkerDrainedMessage;

export type ConfigWorkerRuntimeResult =
  | { readonly ok: true; readonly message: ConfigWorkerRuntimeMessage }
  | { readonly ok: false; readonly error: ConfigWorkerRuntimeError };

/**
 * Addresses one serving version of a worker process. `admission_sequence` is only
 * present when the caller addresses a concrete ingress admission.
 */
export type WorkerVersionTargetCommand = ConfigProcessIdentity & {
  readonly revision: number;
  readonly content_hash: Sha256Digest;
  readonly plugin_catalog_hash: Sha256Digest;
  readonly admission_sequence?: number;
};

export type WorkerPrepareVersionCommand = WorkerVersionTargetCommand & {
  readonly activated_plugin_names: readonly string[];
  readonly aggregate: ConfigurationAggregate;
};

export type WorkerVersionSlots = readonly ServingVersionSlotSnapshot[];

export interface ConfigWorkerRuntimeController {
  apply(input: unknown): Promise<ConfigWorkerRuntimeResult>;
  drainStatus(): ConfigWorkerRuntimeResult | null;
  failClosed(stopSupervision?: () => Promise<void>): Promise<void>;
  /** Optional so pure in-memory fakes need no change; the production controller implements all of them. */
  prepareVersion?(command: WorkerPrepareVersionCommand): Promise<WorkerVersionSlots>;
  promoteVersion?(command: WorkerVersionTargetCommand): Promise<WorkerVersionSlots>;
  sealVersion?(command: WorkerVersionTargetCommand): Promise<{ readonly outcome: ServingVersionSlotReclaimOutcome; readonly slots: WorkerVersionSlots }>;
  abortPreparedVersion?(command: WorkerVersionTargetCommand): Promise<WorkerVersionSlots>;
  /** `undefined` while the process has no serving handle that owns version slots. */
  versionSlots?(): WorkerVersionSlots | undefined;
}

export type ServingState<ServingHandle> = {
  /**
   * The version this process currently serves. An in-place promotion advances it in place, so
   * drain and failure evidence describe the version that was actually serving.
   */
  command: StartWorkerCommand;
  readonly handle: ServingHandle;
  readonly ready: ConfigReadyMessage;
  drainResult?: ConfigWorkerRuntimeResult;
  drainStarted?: WorkerDrainStartedMessage;
  drainTask?: Promise<void>;
  stopPromise?: Promise<void>;
  cleanupFailure?: unknown;
  drainStartedAt?: number;
  drainTimeout?: ReturnType<typeof setTimeout>;
  exitDeadlineNs?: bigint;
  exitBootId?: string;
  cleanupState?: 'pending' | 'success' | 'failed';
  terminalEvidencePersisted?: boolean;
  acceptingStopped?: true;
  stopped?: true;
};

export type WorkerStartAttempt = {
  readonly command: StartWorkerCommand;
  readonly message: ConfigReadyMessage | ConfigApplyFailedMessage;
};

export function workerFailure(
  command: StartWorkerCommand,
  identity: ConfigProcessIdentity,
  bootNonce: string,
  pid: number,
  error: string,
  failedPlugins: readonly string[],
  serving: ServingState<unknown> | null,
): ConfigApplyFailedMessage {
  return {
    status: 'config-apply-failed', ...identity, boot_nonce: bootNonce, pid,
    target_revision: command.revision, target_content_hash: command.content_hash,
    target_plugin_catalog_hash: command.plugin_catalog_hash,
    serving_revision: serving?.command.revision ?? null,
    serving_content_hash: serving?.command.content_hash ?? null,
    failed_plugins: failedPlugins,
    error,
    publication: command.publication,
  };
}

export function sameStartIdentity(left: StartWorkerCommand, right: StartWorkerCommand): boolean {
  return left.worker_slot === right.worker_slot
    && left.revision === right.revision
    && left.content_hash === right.content_hash
    && left.plugin_catalog_hash === right.plugin_catalog_hash
    && left.master_generation === right.master_generation
    && left.worker_instance_id === right.worker_instance_id
    && left.command === right.command
    && left.activated_plugin_names.length === right.activated_plugin_names.length
    && left.activated_plugin_names.every((name, index) => name === right.activated_plugin_names[index])
    && (left.publication === null
      ? right.publication === null
      : right.publication !== null
        && left.publication.mutation_id === right.publication.mutation_id
        && left.publication.attempt_no === right.publication.attempt_no
        && left.publication.drain_recovery_generation === right.publication.drain_recovery_generation);
}
