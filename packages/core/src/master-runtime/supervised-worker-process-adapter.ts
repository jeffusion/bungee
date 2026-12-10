import { samePublicationIdentity, samePublicationPolicy } from '../config-publication/message-fields';
import { canonicalJson } from '../config-storage/content-hash';
import { parseProcessLifetimeHeldAck, probeExistingProcessLifetimeGuard, type HeldProcessLifetimeGuardFacts, type ProcessLifetimeRetirementFence, type armProcessLifetimeGuard } from '../supervision/process-lifetime-guard';
import { kernelMonotonicNowNs, readKernelDeadlineClockId } from './kernel-monotonic-clock';
import type { ChildProcess } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Sha256Digest } from '@jeffusion/bungee-types';
import type { ConfigMasterMessage, ConfigProcessIdentity, ConfigPublicationIdentity, StartWorkerCommand, WorkerDrainedMessage, WorkerDrainFailedMessage, WorkerDrainStartedMessage, WorkerExitDeadlineEvidence } from '../config-publication/types';
import { parseConfigMasterMessage } from '../config-publication/master-messages';
import type { ConfigWorkerRuntimeMessage, WorkerPrepareVersionCommand, WorkerVersionTargetCommand } from '../config-publication/worker-runtime-contract';
import type { ConfigPublicationWorkerProcess, WorkerExitEvidence } from '../config-publication/coordinator-types';
import {
  deriveWorkerSupervisionCredential,
  parseWorkerDescriptor,
  type WorkerCleanupEvidence,
  type WorkerSupervisionSeed,
  type SupervisionProcessCredential,
} from '../supervision';
import { parseWorkerDescriptorHint } from './supervised-worker-discovery';
import { WorkerControllerClient, type WorkerControllerClientOptions, type WorkerStatusPayload } from './supervised-worker-client';
import {
  captureProcessIdentity,
  ProcessIdentityMissingError,
  probeProcessIdentity,
  probeProcessInstance,
  type CapturedProcessIdentity,
  type ProcessIdentityProbe,
} from './process-identity';
import type { WorkerRuntimeSnapshot } from '../supervision';
import { recordShutdownFailure, shutdownElapsedMs } from './shutdown-diagnostics';
import { recordWorkerInitializationFailure, type WorkerInitializationPhase } from './worker-initialization-diagnostics';

export type WorkerUnavailableEvidence = { readonly kind: 'unavailable'; readonly pid: number };

type WorkerExitRecord = {
  readonly terminalDrain?: WorkerDrainedMessage | WorkerDrainFailedMessage;
  readonly cleanup_state?: 'success' | 'failed';
};

/**
 * Host-private, immutable first configuration target observed for one physical worker
 * instance. It intentionally carries only the three routing-critical fields and is
 * pinned from the first start command so a bootstrap observer can associate a strict,
 * immutable target while the worker's signed status is still a candidate. It is not a
 * serving snapshot and never proves that the target was applied.
 */
export type SupervisedWorkerConfigurationTarget = Readonly<{
  readonly revision: number;
  readonly content_hash: Sha256Digest;
  readonly plugin_catalog_hash: Sha256Digest;
}>;

/** Deep-freezes a validated, acyclic command/status tree so no holder can re-mutate it. */
function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value;
  Object.freeze(value);
  for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  return value;
}

function sameConfigurationTarget(left: SupervisedWorkerConfigurationTarget, right: SupervisedWorkerConfigurationTarget): boolean {
  return left.revision === right.revision && left.content_hash === right.content_hash
    && left.plugin_catalog_hash === right.plugin_catalog_hash;
}

/**
 * Injectable OS-level exact-process operations. Production uses the real
 * capture/probe from ./process-identity; unit tests replace these so fake
 * children never touch the operating system. There is deliberately no
 * terminate: registered workers are never OS-force-signaled.
 */
export type ProcessIdentityControl = Readonly<{
  readonly capture: (pid: number, processInstanceId: string) => Promise<CapturedProcessIdentity>;
  readonly probe: (expected: CapturedProcessIdentity) => Promise<ProcessIdentityProbe>;
  readonly probeInstance?: (pid: number, processInstanceId: string) => Promise<ProcessIdentityProbe>;
}>;

const DRAIN_POLL_DELAYS_MS = [25, 50, 100, 250, 500, 1_000] as const;

const DEFAULT_PROCESS_IDENTITY: ProcessIdentityControl = {
  capture: (pid, processInstanceId) => captureProcessIdentity(pid, processInstanceId),
  probe: (expected) => probeProcessIdentity(expected),
  probeInstance: (pid, processInstanceId) => probeProcessInstance(pid, processInstanceId),
};

export type SupervisedConfigWorkerProcessAdapterOptions = {
  readonly identity: ConfigProcessIdentity;
  readonly descriptorPath: string;
  readonly supervisionSeed: WorkerSupervisionSeed;
  readonly client: Omit<WorkerControllerClientOptions, 'baseUrl' | 'credential'>;
  readonly child?: ChildProcess;
  readonly pid?: number;
  readonly readyClient?: WorkerControllerClient;
  readonly clientFor?: (options: WorkerControllerClientOptions) => WorkerControllerClient;
  readonly initializationTimeoutMs?: number;
  readonly processIdentity?: ProcessIdentityControl;
  readonly kernelBootId?: () => Promise<string>;
  readonly readDescriptor?: () => Promise<unknown>;
  readonly lifetimeGuard?: ReturnType<typeof armProcessLifetimeGuard>;
};

export class SupervisedConfigWorkerProcessAdapter implements ConfigPublicationWorkerProcess {
  readonly slot: number;
  readonly identity: ConfigProcessIdentity;
  readonly pid: number;
  readonly origin: 'spawned' | 'adopted';
  readonly initialization: Promise<void>;
  private readonly messageListeners = new Set<(message: unknown) => void>();
  private readonly exitListeners = new Set<(evidence: WorkerExitEvidence) => void>();
  private readonly unavailableListeners = new Set<(evidence: WorkerUnavailableEvidence) => void>();
  private client: WorkerControllerClient | null = null;
  private lastStatus: WorkerStatusPayload | null = null;
  private configurationTargetFact: SupervisedWorkerConfigurationTarget | null = null;
  private configurationPublication: ConfigPublicationIdentity | null = null;
  bootNonce: string | null = null;
  private clientStateUnsubscribe: (() => void) | null = null;
  private exitEvidence: WorkerExitEvidence | null = null;
  private capturedIdentity: CapturedProcessIdentity | null = null;
  private readonly identityControl: ProcessIdentityControl;
  private stopped = false;
  private drainPoll: { readonly drainId: string; readonly controller: AbortController } | null = null;
  private drainCommand: Extract<ConfigMasterMessage, { command: 'drain-worker' }> | null = null;
  private drainStatusFailureReported = false;
  private exitPublication: Promise<WorkerExitEvidence> | null = null;
  kernelBootId: string | undefined;
  private heldGuard: HeldProcessLifetimeGuardFacts | null = null;
  private retirementFence: ProcessLifetimeRetirementFence | null = null;
  get lifetimeGuardFacts(): HeldProcessLifetimeGuardFacts | null { return this.heldGuard; }
  releaseLifetimeRetirementFence(): void { this.retirementFence?.close(); this.retirementFence = null; }

  constructor(private readonly options: SupervisedConfigWorkerProcessAdapterOptions) {
    this.identity = options.identity;
    this.slot = options.identity.worker_slot;
    this.origin = options.child === undefined ? 'adopted' : 'spawned';
    this.pid = options.child?.pid ?? options.pid ?? 0;
    this.identityControl = options.processIdentity ?? DEFAULT_PROCESS_IDENTITY;
    if (this.origin === 'spawned' && this.pid <= 0) throw new Error('supervised child has no PID');
    if (options.child !== undefined) {
      options.child.once('exit', () => this.emitExit());
      options.child.once('error', () => undefined);
    }
    this.initialization = this.initialize();
  }

  private async initialize(): Promise<void> {
    const startedAt = performance.now();
    const reportFailure = (phase: WorkerInitializationPhase, error: unknown): void => {
      recordWorkerInitializationFailure({ phase, pid: this.pid, origin: this.origin, elapsedMs: shutdownElapsedMs(startedAt) }, error);
    };
    try { this.kernelBootId = await (this.options.kernelBootId ?? readKernelDeadlineClockId)(); }
    catch (error) { reportFailure('kernel_clock', error); throw error; }
    if (this.options.readyClient !== undefined) {
      await this.loadHeldGuard();
      // Exact identity is captured before anything else: a wrong or unknown capture
      // rejects initialization before the ready client's control-state subscription
      // is retained.
      this.bootNonce = this.options.readyClient.credential.identity.boot_nonce;
      try { this.capturedIdentity = await this.identityControl.capture(this.pid, this.identity.worker_instance_id); }
      catch (error) { if (this.heldGuard === null) { reportFailure('os_identity_capture', error); throw error; } }
      this.client = this.options.readyClient;
      this.bootNonce = this.client.credential.identity.boot_nonce;
      this.lastStatus = this.client.cachedStatus;
      this.clientStateUnsubscribe = this.client.subscribeControlState((state) => {
        if (state === 'unavailable' || state === 'recovering') {
          const evidence: WorkerUnavailableEvidence = { kind: 'unavailable', pid: this.pid };
          for (const listener of [...this.unavailableListeners]) listener(evidence);
        }
      });
      return;
    }
    const timeoutMs = this.options.initializationTimeoutMs ?? 30_000;
    const deadline = Date.now() + timeoutMs;
    let lastError: unknown;
    let phase: WorkerInitializationPhase = 'descriptor_read';
    while (Date.now() < deadline) {
      if (this.stopped) {
        const error = new Error('supervised worker exited during initialization');
        reportFailure('adapter_stopped', error);
        throw error;
      }
      try {
        phase = 'descriptor_read';
        const raw = this.options.readDescriptor === undefined
          ? JSON.parse(await readFile(this.options.descriptorPath, 'utf8')) as unknown
          : await this.options.readDescriptor();
        phase = 'descriptor_validation';
        const hint = parseWorkerDescriptorHint(raw);
        if (hint.master_generation !== this.identity.master_generation || hint.worker_instance_id !== this.identity.worker_instance_id
          || hint.worker_slot !== this.identity.worker_slot) throw new Error('worker descriptor identity mismatch');
        const credential = deriveWorkerSupervisionCredential(this.options.supervisionSeed, hint.boot_nonce);
        const descriptor = parseWorkerDescriptor(raw, credential);
        await this.loadHeldGuard(descriptor);
        this.bootNonce = descriptor.boot_nonce;
        if (descriptor.control_port !== hint.control_port || descriptor.pid !== this.pid && this.origin === 'spawned') throw new Error('worker descriptor process mismatch');
        if (this.capturedIdentity === null) {
          // Exact OS identity must be captured before control attach succeeds. A freshly
          // exec'd child may not expose its marker argv yet, so transient capture failures
          // retry within the same initialization deadline; a wrong or unknown identity
          // never reaches attach and therefore never becomes ready.
          phase = 'os_identity_capture';
          try { this.capturedIdentity = await this.identityControl.capture(this.pid, this.identity.worker_instance_id); }
          catch (error) { if (this.heldGuard === null || this.origin === 'spawned') throw error; }
        }
        phase = 'control_attach';
        if (this.client === null) {
          const clientOptions: WorkerControllerClientOptions = { ...this.options.client, baseUrl: `http://127.0.0.1:${descriptor.control_port}`, credential };
          this.client = this.options.clientFor?.(clientOptions) ?? new WorkerControllerClient(clientOptions);
          this.clientStateUnsubscribe = this.client.subscribeControlState((state) => {
            if (state === 'unavailable' || state === 'recovering') {
              const evidence: WorkerUnavailableEvidence = { kind: 'unavailable', pid: this.pid };
              for (const listener of [...this.unavailableListeners]) listener(evidence);
            }
          });
        }
        this.lastStatus = await this.client.attach();
        return;
      } catch (error) {
        lastError = error;
        if (this.origin === 'adopted' && error instanceof ProcessIdentityMissingError) {
          try {
            const record = await this.readExitRecord();
            const probe = this.identityControl.probeInstance === undefined
              ? await probeProcessInstance(this.pid, this.identity.worker_instance_id)
              : await this.identityControl.probeInstance(this.pid, this.identity.worker_instance_id);
            if (record !== null && (probe === 'dead' || probe === 'mismatch')) {
              this.publishExitEvidence(record);
              return;
            }
          } catch { /* no matching signed terminal and exact dead-process proof: keep discovery unknown */ }
        }
        await Bun.sleep(25);
      }
    }
    reportFailure(phase, lastError);
    throw new Error(`supervised worker initialization timed out: ${lastError instanceof Error ? lastError.message : String(lastError)}`);
  }


  private async loadHeldGuard(descriptor?: ReturnType<typeof parseWorkerDescriptor>): Promise<void> {
    if (this.heldGuard !== null) return;
    // Windows keeps its same-domain identity checks. Injected OS controls support
    // deterministic tests; production native discovery requires the current format.
    if (this.options.processIdentity !== undefined && this.options.lifetimeGuard === undefined) return;
    if (process.platform === 'win32' && this.options.lifetimeGuard === undefined) return;
    const raw: unknown = JSON.parse(await readFile(`${this.options.descriptorPath}.held`, 'utf8'));
    const nonce = (raw as { boot_nonce?: unknown }).boot_nonce;
    if (typeof nonce !== 'string') throw new Error('worker lifetime guard held acknowledgement is missing');
    const credential = deriveWorkerSupervisionCredential(this.options.supervisionSeed, nonce);
    const ack = parseProcessLifetimeHeldAck(raw, credential.process_key);
    if (ack.guard.process_instance_id !== this.identity.worker_instance_id
      || (descriptor !== undefined && (descriptor.boot_nonce !== nonce
        || canonicalJson(descriptor.lifetime_guard ?? null) !== canonicalJson(ack.guard)))) throw new Error('worker lifetime guard identity mismatch');
    if (this.options.lifetimeGuard !== undefined) this.options.lifetimeGuard.closeAfterHeldAck(ack.guard);
    const { held: _held, ...facts } = ack.guard;
    const probe = probeExistingProcessLifetimeGuard(facts);
    if (probe.kind === 'confirmed') { probe.fence.close(); throw new Error('worker lifetime guard is no longer held'); }
    if (probe.kind !== 'live') throw new Error('worker lifetime guard proof is unknown; offline conversion is required for older descriptors');
    this.heldGuard = ack.guard;
  }

  private publishExitEvidence(record: WorkerExitRecord | null = null): WorkerExitEvidence {
    this.stopped = true;
    this.client?.disconnect(false);
    const evidence: WorkerExitEvidence = {
      exited: true, pid: this.pid,
      ...(record?.terminalDrain === undefined ? {} : { terminalDrain: record.terminalDrain }),
      ...(record?.cleanup_state === undefined ? {} : { cleanup_state: record.cleanup_state }),
    };
    this.exitEvidence = evidence;
    this.drainPoll?.controller.abort();
    for (const listener of [...this.exitListeners]) listener(evidence);
    return evidence;
  }

  private emitExit(): void {
    if (this.exitEvidence !== null || this.origin !== 'spawned') return;
    this.exitPublication ??= this.readExitRecord().then(
      (record) => this.publishExitEvidence(record),
      () => this.publishExitEvidence(),
    );
  }

  /**
   * Reads one signed descriptor snapshot. Only evidence matching this exact boot,
   * OS identity and (once a start was dispatched) target/internal publication is
   * returned; anything unreadable or foreign stays unknown. A candidate that never
   * reached `config-ready` has no drain message, so its release proof is the
   * signed terminal cleanup record, never the `/shutdown` acknowledgement.
   */
  private async readExitRecord(): Promise<WorkerExitRecord | null> {
    const raw = this.options.readDescriptor === undefined
      ? JSON.parse(await readFile(this.options.descriptorPath, 'utf8')) as unknown
      : await this.options.readDescriptor();
    const hint = parseWorkerDescriptorHint(raw);
    if (hint.master_generation !== this.identity.master_generation
      || hint.worker_instance_id !== this.identity.worker_instance_id || hint.worker_slot !== this.slot) return null;
    const credential = deriveWorkerSupervisionCredential(this.options.supervisionSeed, hint.boot_nonce);
    const descriptor = parseWorkerDescriptor(raw, credential);
    if (descriptor.pid !== this.pid || descriptor.boot_nonce !== this.bootNonce) return null;
    const record: { terminalDrain?: WorkerDrainedMessage | WorkerDrainFailedMessage; cleanup_state?: 'success' | 'failed' } = {};
    const message = descriptor.evidence.message;
    if ((message?.status === 'worker-drained' || message?.status === 'worker-drain-failed')
      && descriptor.evidence.kind === (message.status === 'worker-drained' ? 'drained' : 'drain-failed')
      && message.pid === this.pid && message.master_generation === this.identity.master_generation
      && message.worker_instance_id === this.identity.worker_instance_id && message.worker_slot === this.slot
      && message.boot_nonce === descriptor.boot_nonce && message.boot_id === this.kernelBootId) {
      const task = this.drainCommand;
      if (task === null || (message.drain_id === task.drain_id
        && samePublicationPolicy(message.policy, task.policy)
        && message.revision === task.revision && message.content_hash === task.content_hash
        && message.plugin_catalog_hash === task.plugin_catalog_hash
        && samePublicationIdentity(message.publication, task.publication))) {
        record.terminalDrain = message;
      }
    }
    const cleanup = descriptor.cleanup;
    if (cleanup !== undefined && descriptor.phase === 'stopped' && this.cleanupMatches(cleanup, descriptor)) {
      record.cleanup_state = cleanup.cleanup_state;
    }
    return record.terminalDrain === undefined && record.cleanup_state === undefined ? null : record;
  }

  /** The signed cleanup must belong to this boot attempt's exact target and publication. */
  private cleanupMatches(cleanup: WorkerCleanupEvidence, descriptor: ReturnType<typeof parseWorkerDescriptor>): boolean {
    const target = this.configurationTargetFact;
    // Negative proof: this exact boot never began processing a start. It requires
    // the whole descriptor to say so (no ready/apply/drain evidence, no serving
    // port, no target and no publication), not just null cleanup fields.
    const noAppliedStart = cleanup.revision === null && cleanup.content_hash === null
      && cleanup.plugin_catalog_hash === null && cleanup.publication === null
      && descriptor.revision === null && descriptor.content_hash === null
      && descriptor.plugin_catalog_hash === null && descriptor.private_port === null
      && descriptor.evidence.kind === 'candidate' && descriptor.evidence.message === undefined;
    if (noAppliedStart) return true;
    if (target === null) return false;
    return cleanup.revision === target.revision && cleanup.content_hash === target.content_hash
      && cleanup.plugin_catalog_hash === target.plugin_catalog_hash
      && canonicalJson(cleanup.publication) === canonicalJson(this.configurationPublication);
  }

  /** Exact OS identity captured during initialization; null until capture succeeds. */
  get capturedProcessIdentity(): CapturedProcessIdentity | null { return this.capturedIdentity; }

  /**
   * OS-level exit proof. A child exit event still counts as spawned proof; otherwise the
   * saved exact identity is probed: dead or mismatch proves the owned instance is gone
   * (evidence is published to exit listeners), exact means the process is still alive,
   * and unknown throws a sanitized error while the caller retains ownership.
   */
  async verifyExactExit(): Promise<WorkerExitEvidence | null> {
    if (this.exitEvidence !== null) {
      // Physical exit is permanent, but its first descriptor read may precede
      // the final signed cleanup snapshot. Retry only incomplete evidence.
      const terminalIncomplete = this.exitEvidence.terminalDrain?.cleanup_state === undefined
        || this.exitEvidence.terminalDrain.cleanup_state === 'pending';
      if (terminalIncomplete && this.exitEvidence.cleanup_state === undefined) {
        try {
          const record = await this.readExitRecord();
          if (record !== null) this.exitEvidence = { exited: true, pid: this.pid, ...record };
        } catch { /* retain OS exit proof; unreadable cleanup remains unknown */ }
      }
      return this.exitEvidence;
    }
    if (this.exitPublication !== null) return this.exitPublication;
    if (this.heldGuard !== null) {
      const { held: _held, ...facts } = this.heldGuard;
      const proof = probeExistingProcessLifetimeGuard(facts);
      if (proof.kind === 'live') return null;
      if (proof.kind === 'unknown') throw new Error(`worker lifetime guard exit proof is unknown (${proof.reason})`);
      this.retirementFence = proof.fence;
      let record: WorkerExitRecord | null = null;
      try { record = await this.readExitRecord(); } catch { /* cleanup remains independent and unknown */ }
      return this.publishExitEvidence(record);
    }
    if (process.platform !== 'win32' && this.options.processIdentity === undefined) {
      throw new Error('worker lifetime guard was not verified; exit remains unknown');
    }
    const startedAt = performance.now();
    const captured = this.capturedIdentity;
    if (captured === null) {
      recordShutdownFailure('worker_exit_probe', { pid: this.pid, origin: this.origin, capturedIdentity: false, lastProbe: 'not_run', probeAttempts: 0 });
      let record: WorkerExitRecord | null = null;
      try { record = await this.readExitRecord(); } catch { /* invalid terminal evidence is not an exit proof */ }
      let probe: ProcessIdentityProbe;
      try {
        probe = this.identityControl.probeInstance === undefined
          ? await probeProcessInstance(this.pid, this.identity.worker_instance_id)
          : await this.identityControl.probeInstance(this.pid, this.identity.worker_instance_id);
      }
      catch (error) {
        recordShutdownFailure('worker_exit_probe', { pid: this.pid, origin: this.origin, capturedIdentity: false, lastProbe: 'threw', probeAttempts: 1 }, error);
        throw error;
      }
      if (probe === 'exact') return null;
      if (probe === 'unknown') throw new Error('worker exit state could not be verified against the operating system');
      return this.publishExitEvidence(record);
    }
    let probe: ProcessIdentityProbe;
    try { probe = await this.identityControl.probe(captured); }
    catch (error) {
      recordShutdownFailure('worker_exit_probe', { pid: this.pid, origin: this.origin, capturedIdentity: true, lastProbe: 'threw', probeAttempts: 1, elapsedMs: shutdownElapsedMs(startedAt) }, error);
      throw error;
    }
    if (probe === 'dead' || probe === 'mismatch') {
      let record: WorkerExitRecord | null = null;
      try { record = await this.readExitRecord(); }
      catch (error) {
        recordShutdownFailure('worker_exit_probe', { pid: this.pid, origin: this.origin, lastProbe: 'unknown' }, error);
      }
      return this.publishExitEvidence(record);
    }
    recordShutdownFailure('worker_exit_probe', { pid: this.pid, origin: this.origin, capturedIdentity: true, lastProbe: probe, probeAttempts: 1, elapsedMs: shutdownElapsedMs(startedAt) });
    if (probe === 'exact') return null;
    throw new Error('worker exit state could not be verified against the operating system');
  }

  private async readyClient(): Promise<WorkerControllerClient> {
    if (this.stopped) throw new Error('supervised worker adapter is disconnected');
    await this.initialization;
    if (this.client === null) throw new Error('supervised worker client is unavailable');
    return this.client;
  }

  private async versionCommand(
    run: (client: WorkerControllerClient) => Promise<WorkerStatusPayload>,
  ): Promise<WorkerStatusPayload> {
    const client = await this.readyClient();
    const status = await run(client);
    this.lastStatus = status;
    return status;
  }

  prepareVersion(command: WorkerPrepareVersionCommand, deadline?: number): Promise<WorkerStatusPayload> {
    return this.versionCommand(client => client.prepareVersion(command, deadline));
  }

  async promoteVersion(command: WorkerVersionTargetCommand, deadline?: number): Promise<WorkerStatusPayload> {
    const status = await this.versionCommand(client => client.promoteVersion(command, deadline));
    // The physical instance now serves this version; its signed cleanup evidence will name it.
    if (this.configurationTargetFact !== null) {
      this.configurationTargetFact = Object.freeze({ revision: command.revision, content_hash: command.content_hash,
        plugin_catalog_hash: command.plugin_catalog_hash });
    }
    return status;
  }

  sealVersion(command: WorkerVersionTargetCommand, deadline?: number): Promise<WorkerStatusPayload> {
    return this.versionCommand(client => client.sealVersion(command, deadline));
  }

  abortPreparedVersion(command: WorkerVersionTargetCommand, deadline?: number): Promise<WorkerStatusPayload> {
    return this.versionCommand(client => client.abortPreparedVersion(command, deadline));
  }

  get controlState(): WorkerControllerClient['state'] { return this.client?.state ?? 'detached'; }
  get supervisionCredential(): SupervisionProcessCredential | null { return this.client?.credential ?? null; }
  get cachedStatus(): WorkerStatusPayload | null { return this.lastStatus; }
  /**
   * Latest worker-signed status from the currently bound control client, falling back to
   * the last status recorded here. The client updates its own cached snapshot on lease
   * renewal and recovery, so this is fresher than `cachedStatus`; it is a read-only
   * observation and does not change the existing exact-session gate.
   */
  get latestSignedStatus(): WorkerStatusPayload | null { return this.client?.cachedStatus ?? this.lastStatus; }
  /**
   * Host-private, frozen first start target for this physical instance. The command is
   * first routed through the existing safe snapshot/parse (`parseConfigMasterMessage`),
   * which rejects getters/Proxies and fully validates the aggregate, hashes, activated
   * names and publication; the parsed DTO is deep-frozen and only then pinned, before the
   * ready client is awaited and before any command is dispatched. A later start for a
   * different target is rejected, as is a start whose identity does not match this
   * adapter; an adopted worker that never received a start command reports null.
   */
  get configurationTarget(): SupervisedWorkerConfigurationTarget | null { return this.configurationTargetFact; }
  get hasDrainTask(): boolean { return this.drainCommand !== null; }

  /**
   * Pins the first start target from an already validated, deep-frozen command. A foreign
   * identity never pins and is rejected without dispatch. The same target may be retried
   * (idempotent), while a second, different target for the same physical instance is
   * rejected.
   */
  private pinStartTarget(message: StartWorkerCommand): void {
    if (message.master_generation !== this.identity.master_generation
      || message.worker_instance_id !== this.identity.worker_instance_id
      || message.worker_slot !== this.identity.worker_slot) {
      throw new Error('supervised worker start command identity does not match this adapter');
    }
    const target: SupervisedWorkerConfigurationTarget = Object.freeze({
      revision: message.revision,
      content_hash: message.content_hash,
      plugin_catalog_hash: message.plugin_catalog_hash,
    });
    const pinned = this.configurationTargetFact;
    if (pinned === null) {
      this.configurationTargetFact = target;
      this.configurationPublication = message.publication;
      return;
    }
    if (!sameConfigurationTarget(pinned, target)) {
      throw new Error('supervised worker physical instance already has a different configuration target');
    }
  }

  async status(timeoutMs?: number): Promise<WorkerStatusPayload> {
    const client = await this.readyClient();
    const previous = this.lastStatus?.evidence.message;
    let boundedTimeout = timeoutMs;
    if (previous?.status === 'worker-drained' || previous?.status === 'worker-drain-failed') {
      if (previous.boot_id !== this.kernelBootId) throw new Error('worker exit boot identity is unknown or mismatched');
      const remainingNs = BigInt(previous.exit_deadline_ns) - kernelMonotonicNowNs();
      const remainingMs = remainingNs <= 0n ? 0 : Number((remainingNs + 999_999n) / 1_000_000n);
      if (remainingMs <= 0) throw new Error('worker exit deadline expired');
      boundedTimeout = boundedTimeout === undefined ? remainingMs : Math.min(boundedTimeout, remainingMs);
    }
    const status = await client.status(boundedTimeout);
    this.lastStatus = status;
    return status;
  }

  async drainStatus(timeoutMs?: number): Promise<WorkerDrainStartedMessage | WorkerDrainedMessage | WorkerDrainFailedMessage | null> {
    const startedAt = performance.now();
    let status: WorkerStatusPayload;
    try {
      status = await this.status(timeoutMs);
      this.drainStatusFailureReported = false;
    } catch (error) {
      // One sanitized record per consecutive failure distinguishes unavailable
      // control status from the separate exact-process probe during retirement.
      if (!this.drainStatusFailureReported) {
        this.drainStatusFailureReported = true;
        recordShutdownFailure('worker_drain_status', { pid: this.pid, origin: this.origin,
          elapsedMs: shutdownElapsedMs(startedAt), ...(timeoutMs === undefined ? {} : { timeoutMs }) }, error);
      }
      throw error;
    }
    if (status.evidence.kind === 'draining' && status.evidence.message?.status === 'worker-draining') {
      return status.evidence.message;
    }
    if (status.evidence.kind === 'drained' && status.evidence.message?.status === 'worker-drained') {
      if (status.evidence.message.boot_id !== this.kernelBootId) throw new Error('worker exit boot identity is unknown or mismatched');
      return status.evidence.message;
    }
    if (status.evidence.kind === 'drain-failed' && status.evidence.message?.status === 'worker-drain-failed') {
      if (status.evidence.message.boot_id !== this.kernelBootId) throw new Error('worker exit boot identity is unknown or mismatched');
      return status.evidence.message;
    }
    return null;
  }

  async runtimeSnapshot(signal?: AbortSignal): Promise<WorkerRuntimeSnapshot> {
    if (this.stopped || signal?.aborted) throw new Error('supervised worker adapter is disconnected');
    const deadline = Date.now() + 750;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort('deadline'), 750);
    const abort = () => controller.abort(signal?.reason);
    signal?.addEventListener('abort', abort, { once: true });
    const timeout = new Promise<never>((_, reject) => controller.signal.addEventListener('abort', () => reject(new Error('worker runtime snapshot timed out')), { once: true }));
    const operation = (async () => {
      const client = await this.readyClient();
      if (this.stopped || controller.signal.aborted) throw new Error('worker runtime snapshot timed out');
      return client.runtimeSnapshot(controller.signal, deadline);
    })();
    try { return await Promise.race([operation, timeout]); }
    finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      void operation.catch(() => undefined);
    }
  }

  private publish(message: ConfigWorkerRuntimeMessage | undefined): void {
    if (message === undefined) return;
    for (const listener of [...this.messageListeners]) listener(message);
  }

  async send(input: ConfigMasterMessage): Promise<void> {
    // The caller's object is snapshotted and validated once, before any getter, guard, or
    // pin runs; every later step (pin and dispatch) uses only the independent parsed DTO.
    const message = parseConfigMasterMessage(input);
    if (message.command === 'drain-worker') this.drainCommand = message;
    else this.pinStartTarget(deepFreeze(message));
    const startedAt = performance.now();
    let deadline: number | undefined;
    try {
      if (message.command === 'drain-worker') {
        if (message.start_boot_id !== this.kernelBootId) throw new Error('worker start deadline boot identity is unknown or mismatched');
        const remaining = BigInt(message.start_deadline_ns) - kernelMonotonicNowNs();
        deadline = performance.now() + Number((remaining + 999_999n) / 1_000_000n);
        if (remaining <= 0n) throw new Error('worker drain start deadline expired before control dispatch');
      }
      const client = await this.readyClient();
      if (deadline !== undefined && performance.now() >= deadline) {
        this.followDrain(client, message as Extract<ConfigMasterMessage, { command: 'drain-worker' }>);
        throw new Error('worker drain start deadline expired before control dispatch');
      }
      try {
        const status = message.command === 'drain-worker' ? await client.drain(message, deadline) : await client.start(message);
        this.lastStatus = status;
        this.publish(status.evidence.message);
      } finally {
        if (message.command === 'drain-worker') this.followDrain(client, message);
      }
    } catch (error) {
      if (message.command === 'drain-worker') {
        recordShutdownFailure('worker_drain_command', { pid: this.pid, origin: this.origin,
          elapsedMs: shutdownElapsedMs(startedAt), timeoutMs: message.policy.drain_start_timeout_ms,
          deadlineExceeded: deadline !== undefined && performance.now() >= deadline,
          commandOutcome: 'failed' }, error);
      }
      throw error;
    }
  }

  private followDrain(client: WorkerControllerClient, command: Extract<ConfigMasterMessage, { command: 'drain-worker' }>): void {
    if (this.stopped || this.exitEvidence !== null || this.drainPoll?.drainId === command.drain_id) return;
    this.drainPoll?.controller.abort();
    const controller = new AbortController();
    this.drainPoll = { drainId: command.drain_id, controller };
    const task = (async () => {
      let delayIndex = 0;
      while (!controller.signal.aborted) {
        try {
          const previousMessage = this.lastStatus?.evidence.message;
          const remainingMs = previousMessage?.status === 'worker-draining'
            ? previousMessage.remaining_ms : command.policy.worker_exit_timeout_ms;
          const status = await client.status(Math.max(1, Math.min(remainingMs, command.policy.worker_exit_timeout_ms)));
          if (controller.signal.aborted) return;
          this.lastStatus = status;
          const evidence = status.evidence;
          if (evidence.kind === 'drained' && evidence.message?.status === 'worker-drained'
            && evidence.message.drain_id === command.drain_id) {
            this.publish(evidence.message);
            return;
          }
          if (evidence.kind === 'drain-failed' && evidence.message?.status === 'worker-drain-failed'
            && evidence.message.drain_id === command.drain_id) {
            this.publish(evidence.message);
            return;
          }
          if (evidence.kind === 'draining' && evidence.message?.status === 'worker-draining') {
            if (evidence.message.drain_id !== command.drain_id) return;
            this.publish(evidence.message);
          }
          if (evidence.kind === 'ready' || evidence.kind === 'candidate' || evidence.kind === 'apply-failed') return;
        } catch {
          if (controller.signal.aborted) return;
          // Lost status control is unknown; continue exact-process tracking without a false exit proof.
          try { await this.verifyExactExit(); } catch { /* retain ownership on an unknown probe */ }
        }
        if (controller.signal.aborted) return;
        const delay = DRAIN_POLL_DELAYS_MS[delayIndex]!;
        delayIndex = Math.min(delayIndex + 1, DRAIN_POLL_DELAYS_MS.length - 1);
        await sleep(delay, undefined, { signal: controller.signal, ref: false }).catch(() => undefined);
      }
    })();
    void task.finally(() => { if (this.drainPoll?.controller === controller) this.drainPoll = null; });
  }

  subscribeMessage(listener: (message: unknown) => void): () => void {
    this.messageListeners.add(listener);
    return () => { this.messageListeners.delete(listener); };
  }

  subscribeExit(listener: (evidence: WorkerExitEvidence) => void): () => void {
    this.exitListeners.add(listener);
    if (this.exitEvidence !== null) listener(this.exitEvidence);
    return () => { this.exitListeners.delete(listener); };
  }

  subscribeUnavailable(listener: (evidence: WorkerUnavailableEvidence) => void): () => void {
    this.unavailableListeners.add(listener);
    return () => { this.unavailableListeners.delete(listener); };
  }

  onUnavailable(listener: (evidence: WorkerUnavailableEvidence) => void): () => void {
    return this.subscribeUnavailable(listener);
  }

  async terminate(mode: 'graceful' | 'force', timeoutMs?: number, exitDeadline?: WorkerExitDeadlineEvidence): Promise<void> {
    if (this.stopped) return;
    if (mode === 'force') {
      // Registered workers are never OS-force-signaled: without pidfd/FFI a bare PID may
      // already belong to a replacement process, so force always fails closed and the
      // caller retains ownership. Exit proof comes from graceful shutdown plus
      // verifyExactExit, never from a signal.
      throw new Error('worker force termination is unsupported; exit proof requires graceful shutdown or OS verification');
    }
    const client = await this.readyClient();
    if (exitDeadline !== undefined && exitDeadline.boot_id !== this.kernelBootId) {
      throw new Error('worker exit boot identity is unknown or mismatched');
    }
    const remainingNs = exitDeadline === undefined ? null
      : BigInt(exitDeadline.exit_deadline_ns) - kernelMonotonicNowNs();
    const remainingByKernel = remainingNs === null ? Number.POSITIVE_INFINITY
      : remainingNs <= 0n ? 0 : Number((remainingNs + 999_999n) / 1_000_000n);
    const remainingMs = Math.min(timeoutMs ?? 5_000, remainingByKernel);
    if (remainingMs <= 0) throw new Error('worker shutdown deadline expired before control dispatch');
    await client.shutdown(remainingMs);
  }

  disconnect(): void {
    const alreadyStopped = this.stopped;
    this.stopped = true;
    this.drainPoll?.controller.abort();
    this.clientStateUnsubscribe?.();
    this.clientStateUnsubscribe = null;
    this.client?.disconnect();
    // Capture failed before the discovery client became this.client: release it as well,
    // exactly once, so a failed adoption never leaks the discovery control connection.
    if (!alreadyStopped && this.client === null) this.options.readyClient?.disconnect();
  }
}
