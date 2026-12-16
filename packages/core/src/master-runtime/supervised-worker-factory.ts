import type { AsyncConfigRepository } from '../config-storage/async-config-repository';
import type { ConfirmedLogOwnerEnd } from '../gateway/request-log-contracts';
import type { PublicationRetirement } from '../config-storage/retirement-store';
import { probeExistingProcessLifetimeGuard, armProcessLifetimeGuard, PROCESS_LIFETIME_GUARD_ENV, type ProcessLifetimeGuardFacts } from '../supervision/process-lifetime-guard';
import type { UnsettledWorkerLaunch, WorkerLaunch as DurableWorkerLaunch, WorkerLaunchAllocation, WorkerLaunchAllocationFacts, WorkerLaunchExitEvidence } from '../config-storage';
import { readKernelDeadlineClockId } from './kernel-monotonic-clock';
import { spawn as spawnChild, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { join, resolve } from 'node:path';
import { readdir, readFile } from 'node:fs/promises';
import type { ConfigProcessIdentity } from '../config-publication/types';
import type { ConfigPublicationWorkerFactory, ConfigPublicationWorkerProcess, ServingConfigWorker, WorkerExitEvidence } from '../config-publication/coordinator-types';
import type { ProcessCleanupResult } from '../config-publication/process-cleanup';
import { admissionSetIdentity, parseAdmissionSet, type AdmissionRegistryStatus, type AdmissionSet } from '../ingress';
import type { WorkerLaunch } from './process-options';
import { classifyRecoveryError } from '../config-publication/recovery-disposition';
import { samePublicationIdentity } from '../config-publication/message-fields';
import { canonicalJson, canonicalJsonEquals } from '../config-storage/content-hash';
import { isLowercaseUuid } from '../config-storage/validation';
import { CONFIG_WORKER_ENV_NAMES, type SupervisedWorkerRateLimitSession } from '../config-worker/process-environment';
import { deriveWorkerSupervisionCredential, deriveWorkerSupervisionSeed, parseWorkerDescriptor, removeWorkerDescriptor, serializeWorkerSupervisionSeed, type SupervisionRootKeyMaterial } from '../supervision';
import { discoverSupervisedWorkers, parseWorkerDescriptorHint, type WorkerDiscoveryIssue } from './supervised-worker-discovery';
import { probeProcessInstance, type CapturedProcessIdentity } from './process-identity';
import { SupervisedConfigWorkerProcessAdapter, type ProcessIdentityControl, type SupervisedWorkerConfigurationTarget, type WorkerUnavailableEvidence } from './supervised-worker-process-adapter';
import { WorkerControllerClient, type WorkerControllerClientOptions, type WorkerStatusPayload } from './supervised-worker-client';
import type { SupervisionProcessCredential } from '../supervision';
import type { WorkerRuntimeSnapshot } from '../supervision';
import { importSupervisionCredential, serializeSupervisionCredential } from '../supervision';
import { clearDaemonBootstrapEnvironment, DAEMON_BOOTSTRAP_ENV_NAMES } from '../daemon-control/bootstrap';
import { DAEMON_PROCESS_IDENTITY_MARKER_PREFIX, type Sha256Digest } from '@jeffusion/bungee-types';

export type SupervisedControlPortAllocator = (identity: ConfigProcessIdentity) => number;
export type SupervisedConfigWorkerSpawn = (executable: string, args: readonly string[], options: SpawnOptions) => ChildProcess;

/** Durable pre-fork launch ledger. Registration must succeed before the native fork. */
export type WorkerLaunchRepository = {
  registerWorkerLaunch(
    identity: ConfigProcessIdentity,
    guard: ProcessLifetimeGuardFacts,
    allocation: WorkerLaunchAllocation | null,
    updatedAt: number,
  ): Promise<DurableWorkerLaunch>;
  recordWorkerLaunchExit(workerInstanceId: string, evidence: WorkerLaunchExitEvidence, updatedAt: number): Promise<DurableWorkerLaunch>;
  recordWorkerLaunchCapacityReclaimed(workerInstanceId: string, guard: ProcessLifetimeGuardFacts, updatedAt: number): Promise<void>;
  recordWorkerLaunchAdmitted(workerInstanceId: string, updatedAt: number): Promise<DurableWorkerLaunch>;
  fenceWorkerLaunchNotStarted(mutationId: string, workerSlot: number, attemptNo: number, updatedAt: number): Promise<void>;
  getWorkerLaunch(workerInstanceId: string): Promise<DurableWorkerLaunch | null>;
  /** Authoritative per-allocation facts; `settled` covers fences and exit+cleanup proofs. */
  getWorkerLaunchAllocationFacts(allocation: WorkerLaunchAllocation): Promise<WorkerLaunchAllocationFacts | null>;
  /**
   * Global unsettled inventory: every reservation without a fence/candidate proof and
   * every intent without `exited + cleanup_released`, including admitted workers, old
   * owners and `allocation: null` startup launches.
   */
  getWorkerLaunchInventory(): Promise<readonly UnsettledWorkerLaunch[]>;
};

export type WorkerLaunchCommand = {
  readonly mutation_id: string;
  readonly committed_revision: number;
  readonly attempt_no: number;
};

export type WorkerLaunchDebtSettlement = {
  readonly released: readonly ConfigProcessIdentity[];
  readonly fenced: readonly WorkerLaunchAllocation[];
  readonly unknown: readonly (DurableWorkerLaunch | WorkerLaunchAllocation)[];
};

export type SupervisedConfigWorkerFactoryOptions = {
  readonly launch: WorkerLaunch;
  readonly rootKey: SupervisionRootKeyMaterial;
  readonly runtimeWorkersDirectory: string;
  readonly authority: WorkerControllerClientOptions['authority'];
  readonly masterControlPort: number;
  readonly cwd?: string;
  readonly env?: Readonly<NodeJS.ProcessEnv>;
  readonly accessLogDbPath: string;
  readonly transportSecret: string;
  readonly rateLimitSession?: SupervisedWorkerRateLimitSession;
  readonly shutdownTimeoutMs: number;
  readonly configDbPath?: string;
  readonly client?: Omit<WorkerControllerClientOptions, 'baseUrl' | 'credential' | 'authority'>;
  readonly allocateControlPort?: SupervisedControlPortAllocator;
  readonly descriptorPathFor?: (identity: ConfigProcessIdentity) => string;
  readonly spawn?: SupervisedConfigWorkerSpawn;
  readonly initializationTimeoutMs?: number;
  /** Injectable exact-process OS operations; defaults to the real capture/probe/terminate. */
  readonly processIdentity?: ProcessIdentityControl;
  /** Injectable host boot identity; production always defaults to native OS evidence. */
  readonly kernelBootId?: () => Promise<string>;
  /** Re-checks signed ingress registry membership immediately before orphan cleanup. */
  readonly retirementRepository?: Pick<AsyncConfigRepository, 'getPublicationServingSet' | 'confirmPublicationServingMemberExit' | 'getRetirementDescriptorCleanupState' | 'getRetiredWorkerInstanceIds' | 'getPublicationRetirement' | 'recordPublicationRetirementEvidence' | 'stopPublicationRetirement' | 'getOutstandingPublicationCandidates' | 'recordPublicationCandidateExit'>;
  /** Durable launch ledger; required for real native forks on guard-backed platforms. */
  readonly launchRepository?: WorkerLaunchRepository;
  readonly confirmOrphan?: () => Promise<AdmissionRegistryStatus>;
  /** Best-effort bounded enqueue; recovery proofs need no live process adapter. */
  readonly onRequestLogOwnerEnd?: (fact: ConfirmedLogOwnerEnd) => void;
};

type Owned = { readonly process: SupervisedConfigWorkerProcessAdapter; readonly child?: ChildProcess };

export const STRIPPED_ROOT_ENV_NAMES = [
  'BUNGEE_PLUGIN_SECRETS_KEY', 'BUNGEE_SUPERVISION_ROOT_KEY', 'BUNGEE_ROOT_KEY', 'BUNGEE_MASTER_ROOT_KEY',
  'BUNGEE_MANAGEMENT_HOST', 'BUNGEE_MANAGEMENT_PORT',
  'BUNGEE_INGRESS_CREDENTIAL', 'BUNGEE_INGRESS_TRANSPORT_SECRET',
  CONFIG_WORKER_ENV_NAMES.ingressSupervisionPort, CONFIG_WORKER_ENV_NAMES.ingressProcessInstanceId, CONFIG_WORKER_ENV_NAMES.ingressBootNonce,
  'BUNGEE_PLUGIN_BINDING', 'BUNGEE_PLUGIN_BINDING_ID', 'BUNGEE_PLUGIN_BINDING_OPTIONS',
  'BUNGEE_PLUGIN_OPTIONS', 'BUNGEE_CONTROL_BINDING', 'BUNGEE_CONTROL_OPTIONS', PROCESS_LIFETIME_GUARD_ENV,
  DAEMON_BOOTSTRAP_ENV_NAMES.metadataPath, DAEMON_BOOTSTRAP_ENV_NAMES.bootNonce, DAEMON_BOOTSTRAP_ENV_NAMES.shutdownSecret,
] as const;
const STRIPPED_ROOT_ENV_NAMES_LOWER = new Set(STRIPPED_ROOT_ENV_NAMES.map((name) => name.toLowerCase()));

const DEFAULT_SPAWN: SupervisedConfigWorkerSpawn = (executable, args, options) => spawnChild(executable, [...args], options);

function rateLimitSessionEnvironment(session: SupervisedWorkerRateLimitSession | undefined): NodeJS.ProcessEnv {
  if (session === undefined) return {};
  if (typeof session !== 'object' || session === null || !Number.isSafeInteger(session.supervisionPort)
    || session.supervisionPort < 1 || session.supervisionPort > 65_535) {
    throw new Error('supervised rate-limit ingress port is invalid');
  }
  const ingress = session.expectedIngress;
  if (typeof ingress !== 'object' || ingress === null || !isLowercaseUuid(ingress.process_instance_id)
    || !isLowercaseUuid(ingress.boot_nonce)) {
    throw new Error('supervised rate-limit ingress identity is invalid');
  }
  return {
    [CONFIG_WORKER_ENV_NAMES.ingressSupervisionPort]: String(session.supervisionPort),
    [CONFIG_WORKER_ENV_NAMES.ingressProcessInstanceId]: ingress.process_instance_id,
    [CONFIG_WORKER_ENV_NAMES.ingressBootNonce]: ingress.boot_nonce,
  };
}

export type SupervisedAdoptionResult =
  | { readonly kind: 'adopted'; readonly workers: readonly SupervisedConfigWorkerProcessAdapter[]; readonly serving: readonly ServingConfigWorker[]; readonly issues: readonly WorkerDiscoveryIssue[] }
  | { readonly kind: 'recovering'; readonly code: 'admission_mismatch'; readonly workers: readonly []; readonly issues: readonly WorkerDiscoveryIssue[] }
  | { readonly kind: 'rejected'; readonly code: 'master_control_mismatch'; readonly workers: readonly []; readonly issues: readonly WorkerDiscoveryIssue[] };

export type AuthenticatedOrphanCleanupResult = {
  readonly cleaned: readonly ConfigProcessIdentity[];
  readonly exitUnknown: readonly ConfigProcessIdentity[];
  readonly issues: readonly WorkerDiscoveryIssue[];
};

export type IngressBootWorkerCleanupResult = {
  readonly kind: 'cleaned' | 'cleanup_debt' | 'retryable';
  readonly exited: readonly ConfigProcessIdentity[];
  /** Spawned children without OS exit proof; retry is required. */
  readonly spawnedExitUnconfirmed: readonly ConfigProcessIdentity[];
  /** Adopted workers received authenticated shutdown, but exit remains unproven. */
  readonly adoptedExitUnknown: readonly ConfigProcessIdentity[];
  /** Compatibility aggregate; callers must use the two fields above to choose recovery. */
  readonly exitUnknown: readonly ConfigProcessIdentity[];
} & ({ readonly kind: 'cleaned' | 'cleanup_debt' } | {
  readonly kind: 'retryable';
  readonly code: 'registry_unavailable' | 'registry_changed' | 'worker_facts_unavailable' | 'spawned_exit_unconfirmed';
});

export type IngressBootWorkerCleanupRequest = {
  /** Trusted current registry snapshot; every role is an exact protection set. */
  readonly registry: AdmissionRegistryStatus;
  /** Reads the same fenced registry again immediately before each signal/RPC. */
  readonly getFreshRegistry: () => Promise<AdmissionRegistryStatus>;
};

export type SupervisedWorkerAdmissionIdentity = {
  readonly master_generation: string;
  readonly worker_instance_id: string;
  readonly worker_slot: number;
  readonly boot_nonce: string;
  readonly private_port: number;
  readonly revision: number;
  readonly content_hash: string;
  readonly plugin_catalog_hash: string;
};

export type SupervisedWorkerControlSession = {
  readonly process: SupervisedConfigWorkerProcessAdapter;
  readonly credential: SupervisionProcessCredential;
  readonly controlState: WorkerControllerClient['state'];
  readonly status: () => Promise<WorkerStatusPayload>;
  readonly runtimeSnapshot?: (signal?: AbortSignal) => Promise<WorkerRuntimeSnapshot>;
};

/**
 * Host-private, read-only physical-session facts for one exact supervised worker identity.
 *
 * This is a plain snapshot for master-side decision making. It performs no database read,
 * network call, status RPC, or OS probe, it adds no second registry or permission layer,
 * and it is not an authorization grant: the returned values are the real local facts, not
 * a claim that the worker is ready to serve.
 *
 * `configurationTarget` is the first validated intended start target, pinned before wire dispatch, and may be present
 * while `status.phase` is still `candidate`; it must never be treated as the served
 * snapshot. `status` is an independent deep-frozen copy of the latest worker-signed
 * snapshot observed from the bound control client; `phase`, `frozen`, `revision`,
 * `content_hash` and `plugin_catalog_hash` mirror it for convenience.
 */
export type SupervisedWorkerPhysicalSession = Readonly<{
  readonly process: SupervisedConfigWorkerProcessAdapter;
  /** Host-private credential; not for SDK or plugin surfaces. */
  readonly credential: SupervisionProcessCredential;
  readonly origin: 'spawned' | 'adopted';
  readonly pid: number;
  readonly controlState: WorkerControllerClient['state'];
  readonly committed: boolean;
  readonly captured: CapturedProcessIdentity;
  readonly status: WorkerStatusPayload;
  readonly phase: WorkerStatusPayload['phase'];
  readonly frozen: boolean;
  readonly revision: number | null;
  readonly content_hash: Sha256Digest | null;
  readonly plugin_catalog_hash: Sha256Digest | null;
  readonly configurationTarget: SupervisedWorkerConfigurationTarget | null;
}>;

export class SupervisedConfigWorkerFactoryError extends Error {
  readonly name = 'SupervisedConfigWorkerFactoryError';
  constructor(readonly code: 'already_owned' | 'worker_exit_unconfirmed', message: string) {
    super(message);
  }
}

async function raceWithTimeout(promise: Promise<unknown>, timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>((resolve) => { timer = setTimeout(resolve, timeoutMs); });
  try { await Promise.race([promise, timeout]); }
  finally { clearTimeout(timer); }
}

function identityKey(identity: ConfigProcessIdentity): string {
  return JSON.stringify([identity.master_generation, identity.worker_instance_id, identity.worker_slot]);
}

/** Deep-freezes an acyclic value tree so returned Host-private facts cannot be re-mutated. */
function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value;
  Object.freeze(value);
  for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  return value;
}

export class SupervisedConfigWorkerFactory implements ConfigPublicationWorkerFactory {
  private readonly spawnWorker: SupervisedConfigWorkerSpawn;
  private readonly kernelBootId: () => Promise<string>;
  private rateLimitSession: SupervisedWorkerRateLimitSession | undefined;
  private readonly owned = new Map<ConfigPublicationWorkerProcess, Owned>();
  private readonly identities = new Set<string>();
  private readonly retiredInstanceIds = new Set<string>();
  private readonly retirementProofFences = new Map<string, import('../supervision/process-lifetime-guard').ProcessLifetimeRetirementFence>();
  private readonly clients = new Map<string, { readonly client: WorkerControllerClient; readonly bootNonce: string; readonly port: number }>();
  private readonly adapters = new Map<string, SupervisedConfigWorkerProcessAdapter>();
  private readonly committed = new Set<ConfigPublicationWorkerProcess>();
  /** Exit proofs are keyed by process object: two adapters sharing a PID never consume each other's proof. */
  private readonly exitHistory = new Map<ConfigPublicationWorkerProcess, WorkerExitEvidence>();
  /** Memoized deep-frozen copies of signed status snapshots, keyed by source identity. */
  private readonly frozenStatusCopies = new WeakMap<object, WorkerStatusPayload>();
  private readonly unavailableListeners = new Set<(process: SupervisedConfigWorkerProcessAdapter, evidence: WorkerUnavailableEvidence) => void>();
  private readonly exitListeners = new Set<(process: ConfigPublicationWorkerProcess, evidence: WorkerExitEvidence) => void>();
  private readonly eligibilityListeners = new Set<() => void>();
  /** Last durable launch-exit state written per instance; keeps a later signed cleanup upgrade. */
  private readonly launchExitStates = new Map<string, {
    readonly state: 'unknown' | 'released';
    readonly written: Promise<void>;
  }>();
  /** First durable write failure per instance; it survives entry replacement and later success. */
  private readonly launchExitFailures = new Map<string, { readonly error: unknown }>();

  constructor(private readonly options: SupervisedConfigWorkerFactoryOptions) {
    this.spawnWorker = options.spawn ?? DEFAULT_SPAWN;
    this.kernelBootId = options.kernelBootId ?? readKernelDeadlineClockId;
    this.rateLimitSession = undefined;
    if (options.rateLimitSession !== undefined) this.setRateLimitSession(options.rateLimitSession);
    const port = options.masterControlPort;
    if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
      throw new Error('supervised master control address is invalid');
    }
    if (!Number.isSafeInteger(options.shutdownTimeoutMs) || options.shutdownTimeoutMs <= 0) {
      throw new Error('supervised shutdown timeout is invalid');
    }
  }

  private endRequestLogOwner(workerInstanceId: string, bootNonce: string): void {
    try {
      this.options.onRequestLogOwnerEnd?.({ownerId:`${workerInstanceId}:${bootNonce}`,endedAt:Date.now(),reason:'process_exit'});
    } catch { console.error('Request log recovered owner settlement unavailable'); }
  }

  private async endLaunchRequestLogOwner(launch: DurableWorkerLaunch): Promise<void> {
    if (!this.options.onRequestLogOwnerEnd) return;
    try {
      const raw = JSON.parse(await readFile(join(this.options.runtimeWorkersDirectory, `${launch.identity.worker_instance_id}.json`), 'utf8'));
      const hint = parseWorkerDescriptorHint(raw);
      if (identityKey(hint) !== identityKey(launch.identity)) return;
      const seed = deriveWorkerSupervisionSeed(this.options.rootKey, hint.master_generation, hint.worker_instance_id, hint.worker_slot);
      const descriptor = parseWorkerDescriptor(raw, deriveWorkerSupervisionCredential(seed, hint.boot_nonce));
      if (!descriptor.lifetime_guard) return;
      const {held:_held,...guard} = descriptor.lifetime_guard;
      if (canonicalJson(guard) !== canonicalJson(launch.guard)) return;
      this.endRequestLogOwner(descriptor.worker_instance_id, descriptor.boot_nonce);
    } catch { console.error('Request log recovered launch owner identity unavailable'); }
  }

  async spawn(identity: ConfigProcessIdentity, publication?: WorkerLaunchCommand): Promise<SupervisedConfigWorkerProcessAdapter> {
    const key = identityKey(identity);
    if (this.retiredInstanceIds.has(identity.worker_instance_id)) throw new SupervisedConfigWorkerFactoryError('already_owned', 'retired worker identity cannot rejoin');
    if (this.identities.has(key)) throw new SupervisedConfigWorkerFactoryError('already_owned', 'supervised worker identity is already owned');
    const controlPort = this.options.allocateControlPort?.(identity) ?? 0;
    if (!Number.isSafeInteger(controlPort) || controlPort < 0 || controlPort > 65_535) throw new Error('supervised control port is invalid');
    const descriptorPath = this.options.descriptorPathFor?.(identity)
      ?? join(this.options.runtimeWorkersDirectory, `${identity.worker_instance_id}.json`);
    const seed = deriveWorkerSupervisionSeed(this.options.rootKey, identity.master_generation, identity.worker_instance_id, identity.worker_slot);
    const env: NodeJS.ProcessEnv = { ...(this.options.env ?? process.env) };
    for (const name of Object.keys(env)) {
      if (STRIPPED_ROOT_ENV_NAMES_LOWER.has(name.toLowerCase())) delete env[name];
    }
    clearDaemonBootstrapEnvironment(env);
    const lifetimeGuard = process.platform !== 'win32'
      && (this.options.spawn === undefined || this.options.launchRepository !== undefined)
      ? armProcessLifetimeGuard({ directory: join(this.options.runtimeWorkersDirectory, 'guards'), processInstanceId: identity.worker_instance_id }) : undefined;
    const launchRepository = this.options.launchRepository;
    if (this.options.spawn === undefined && launchRepository === undefined) {
      lifetimeGuard?.closeAfterChildExit();
      throw new Error('worker launch intent storage is unavailable');
    }
    // Reserve the identity before the first await so a concurrent spawn can never pass
    // the ownership checks for the same identity; never mint a replacement to escape debt.
    this.identities.add(key);
    const allocation: WorkerLaunchAllocation | null = publication === undefined ? null : {
      mutation_id: publication.mutation_id, worker_slot: identity.worker_slot, attempt_no: publication.attempt_no,
    };
    if (launchRepository !== undefined && lifetimeGuard !== undefined) {
      try {
        await launchRepository.registerWorkerLaunch(identity, lifetimeGuard.facts, allocation, Date.now());
      } catch (error) {
        lifetimeGuard.closeAfterChildExit();
        this.identities.delete(key);
        throw error;
      }
    }
    let child: ChildProcess;
    try { child = this.spawnWorker(this.options.launch.executable, [...this.options.launch.args,
      `${DAEMON_PROCESS_IDENTITY_MARKER_PREFIX}${identity.worker_instance_id}`], {
      detached: true, shell: false, cwd: this.options.cwd, stdio: lifetimeGuard === undefined ? ['ignore', 'inherit', 'inherit'] : ['ignore', 'inherit', 'inherit', lifetimeGuard.fd],
      env: {
        ...env,
        ...(lifetimeGuard === undefined ? {} : { [PROCESS_LIFETIME_GUARD_ENV]: JSON.stringify(lifetimeGuard.facts) }),
        BUNGEE_WORKER_STARTUP_WATCHDOG_MS: String(this.options.initializationTimeoutMs ?? 30_000),
        BUNGEE_ROLE: 'worker',
        BUNGEE_MASTER_GENERATION: identity.master_generation, BUNGEE_WORKER_INSTANCE_ID: identity.worker_instance_id,
        BUNGEE_WORKER_SLOT: String(identity.worker_slot), BUNGEE_WORKER_CONTROL_PORT: String(controlPort),
         [CONFIG_WORKER_ENV_NAMES.masterControlPort]: String(this.options.masterControlPort),
        BUNGEE_WORKER_SUPERVISION_SEED: serializeWorkerSupervisionSeed(seed), BUNGEE_WORKER_DESCRIPTOR_PATH: resolve(descriptorPath),
        BUNGEE_WORKER_ATTACH_GRACE_MS: '5000',
        BUNGEE_ACCESS_DB_PATH: resolve(this.options.accessLogDbPath), BUNGEE_INTERNAL_TRANSPORT_SECRET: this.options.transportSecret,
        ...(this.options.configDbPath === undefined ? {} : { BUNGEE_CONFIG_DB_PATH: resolve(this.options.configDbPath) }),
        ...rateLimitSessionEnvironment(this.rateLimitSession),
      },
    }); } catch (error) {
      // A rejected fork created no child. Keep the identity reserved (no reuse by
      // another attempt) and record the proof only when the ledger holds an intent.
      lifetimeGuard?.closeAfterChildExit();
      if (allocation !== null) {
        try { await launchRepository?.fenceWorkerLaunchNotStarted(allocation.mutation_id, allocation.worker_slot, allocation.attempt_no, Date.now()); }
        catch { /* unknown stays debt; never retry the fork under this identity */ }
      }
      try { await launchRepository?.recordWorkerLaunchExit(identity.worker_instance_id, { kind: 'not_started' }, Date.now()); }
      catch { /* no intent for a failed registration; nothing to settle */ }
      throw error;
    }
    child.once('exit', () => lifetimeGuard?.closeAfterChildExit());
    child.once('error', () => lifetimeGuard?.closeAfterChildExit());
    // No child.kill anywhere in the spawn path: every spawned worker carries its own
    // startup watchdog (BUNGEE_WORKER_STARTUP_WATCHDOG_MS) and self-terminates, and a
    // bare child PID must never be signaled without OS identity proof.
    child.unref();
    const workerProcess = new SupervisedConfigWorkerProcessAdapter({
      identity, descriptorPath: resolve(descriptorPath), supervisionSeed: seed, lifetimeGuard,
      client: { ...(this.options.client ?? {}), authority: this.options.authority }, child,
      clientFor: (clientOptions) => this.clientFor(identity, clientOptions.authority, clientOptions),
      initializationTimeoutMs: this.options.initializationTimeoutMs,
      processIdentity: this.options.processIdentity,
      kernelBootId: this.kernelBootId,
    });
    this.adapters.set(key, workerProcess);
    this.owned.set(workerProcess, { process: workerProcess, child });
    this.bindUnavailable(workerProcess);
    this.bindExit(workerProcess);
    // Initialization failure keeps ownership by design: the still-bound child exit event
    // or a later dead/mismatch verifyExactExit proof releases it. No OS signal is sent
    // and no ownership map is mutated here.
    void workerProcess.initialization.catch(() => undefined);
    return workerProcess;
  }

  /** Changes only the session captured by workers spawned after this call. */
  setRateLimitSession(session: SupervisedWorkerRateLimitSession): void {
    rateLimitSessionEnvironment(session);
    this.rateLimitSession = {
      supervisionPort: session.supervisionPort,
      expectedIngress: {
        process_instance_id: session.expectedIngress.process_instance_id,
        boot_nonce: session.expectedIngress.boot_nonce,
      },
    };
  }

  async discoverAndAdopt(expectedAdmissionSet: AdmissionSet, options?: { readonly allowPreparedInPlaceCandidate?: boolean }): Promise<SupervisedAdoptionResult> {
    const admission = parseAdmissionSet(expectedAdmissionSet);
    for (const identity of await this.options.retirementRepository?.getRetiredWorkerInstanceIds() ?? []) this.retiredInstanceIds.add(identity);
    let blocked = admission.workers.some(worker => this.retiredInstanceIds.has(worker.worker_instance_id));
    if (this.options.processIdentity === undefined && process.platform !== 'win32') {
      // Reject older/incomplete evidence before any discovery attach changes authority.
      for (const worker of admission.workers) {
        try {
          const raw: unknown = JSON.parse(await readFile(join(this.options.runtimeWorkersDirectory, `${worker.worker_instance_id}.json`), 'utf8'));
          const seed = deriveWorkerSupervisionSeed(this.options.rootKey, worker.master_generation, worker.worker_instance_id, worker.worker_slot);
          const descriptor = parseWorkerDescriptor(raw, deriveWorkerSupervisionCredential(seed, worker.boot_nonce));
          if (descriptor.lifetime_guard === undefined) { blocked = true; continue; }
          const { held: _held, ...facts } = descriptor.lifetime_guard;
          const proof = probeExistingProcessLifetimeGuard(facts);
          if (proof.kind === 'confirmed') {
            this.endRequestLogOwner(worker.worker_instance_id, descriptor.boot_nonce);
            proof.fence.close();
          }
          if (proof.kind !== 'live') blocked = true;
        } catch { blocked = true; }
      }
    }
    if (blocked) return { kind: 'recovering', code: 'admission_mismatch', workers: [], issues: [] };
    const discovered = await discoverSupervisedWorkers({
      runtimeWorkersDirectory: this.options.runtimeWorkersDirectory, rootKey: this.options.rootKey, authority: this.options.authority,
      masterControlPort: this.options.masterControlPort,
      client: { ...(this.options.client ?? {}) }, mode: 'exact-admission', expectedAdmission: admission,
      allowPreparedInPlaceCandidate: options?.allowPreparedInPlaceCandidate,
      clientFor: (identity, authority, clientOptions) => this.clientFor(identity, authority, clientOptions),
    });
    const actual = new Map(discovered.workers.map((worker) => [identityKey({ master_generation: worker.status.master_generation, worker_instance_id: worker.status.worker_instance_id, worker_slot: worker.status.worker_slot }), worker]));
    const complete = discovered.workers.length === admission.workers.length && admission.workers.every((item) => {
      const worker = actual.get(identityKey({ master_generation: item.master_generation, worker_instance_id: item.worker_instance_id, worker_slot: item.worker_slot }));
      if (worker === undefined) return false;
      const status = worker.status;
      const serving = status.boot_nonce === item.boot_nonce && status.private_port === item.private_port && status.revision === admission.revision
        && status.content_hash === admission.content_hash && status.plugin_catalog_hash === admission.plugin_catalog_hash;
      if (serving || options?.allowPreparedInPlaceCandidate !== true) return serving;
      return status.boot_nonce === item.boot_nonce && status.private_port === item.private_port
        && (status.version_slots ?? []).some(slot => slot.revision === admission.revision && slot.content_hash === admission.content_hash
          && slot.plugin_catalog_hash === admission.plugin_catalog_hash && (slot.state === 'prepared' || slot.state === 'active')
          && (slot.admission_sequence === null || slot.admission_sequence === admission.admission_sequence));
    });
    if (!complete) {
      if (discovered.issues.some(({ kind }) => kind === 'master_control_mismatch')) {
        return { kind: 'rejected', code: 'master_control_mismatch', workers: [], issues: discovered.issues };
      }
      return { kind: 'recovering', code: 'admission_mismatch', workers: [], issues: discovered.issues };
    }
    const workers: SupervisedConfigWorkerProcessAdapter[] = [];
    const staged: SupervisedConfigWorkerProcessAdapter[] = [];
    try {
      for (const worker of discovered.workers) {
        const identity: ConfigProcessIdentity = {
          master_generation: worker.status.master_generation, worker_instance_id: worker.status.worker_instance_id, worker_slot: worker.status.worker_slot,
        };
        const key = identityKey(identity);
        const existing = [...this.owned.keys()].find((candidate): candidate is SupervisedConfigWorkerProcessAdapter =>
          candidate instanceof SupervisedConfigWorkerProcessAdapter
          && identityKey(candidate.identity) === key && candidate.bootNonce === worker.status.boot_nonce);
        if (existing !== undefined) {
          workers.push(existing);
          continue;
        }
        const workerProcess = new SupervisedConfigWorkerProcessAdapter({
          identity, descriptorPath: worker.file, supervisionSeed: deriveWorkerSupervisionSeed(this.options.rootKey, identity.master_generation, identity.worker_instance_id, identity.worker_slot),
          client: { ...(this.options.client ?? {}), authority: this.options.authority }, pid: worker.status.pid, readyClient: worker.client,
          clientFor: (clientOptions) => this.clientFor(identity, clientOptions.authority, clientOptions),
          processIdentity: this.options.processIdentity,
          kernelBootId: this.kernelBootId,
        });
        workerProcess.bootNonce = worker.status.boot_nonce;
        // Stage before proving identity: a rejected initialization must disconnect this
        // adapter's discovery client too, not just the previously staged ones, and a
        // wrong or unknown capture rejects initialization before anything is registered
        // as owned.
        staged.push(workerProcess);
        await workerProcess.initialization;
        workers.push(workerProcess);
      }
    } catch (error) {
      // Ownership maps are untouched until every staged adapter proved its identity.
      for (const worker of staged) worker.disconnect();
      throw error;
    }
    // Atomic registration of the fully staged adoption set.
    for (const workerProcess of staged) {
      const key = identityKey(workerProcess.identity);
      this.identities.add(key); this.adapters.set(key, workerProcess); this.owned.set(workerProcess, { process: workerProcess });
      this.bindUnavailable(workerProcess);
      this.bindExit(workerProcess);
    }
    const serving = discovered.workers.map((worker, index) => {
      const message = worker.status.evidence.message;
      if (worker.status.revision === null || worker.status.content_hash === null
        || worker.status.plugin_catalog_hash === null || worker.status.private_port === null) {
        throw new Error('adopted worker status is not serving');
      }
      return Object.freeze({
        process: workers[index]!, revision: worker.status.revision,
        boot_nonce: worker.status.boot_nonce,
        content_hash: worker.status.content_hash, plugin_catalog_hash: worker.status.plugin_catalog_hash,
        private_port: worker.status.private_port,
        publication: message !== undefined && 'publication' in message ? message.publication : null,
      }) satisfies ServingConfigWorker;
    });
    return { kind: 'adopted', workers, serving, issues: discovered.issues };
  }

  snapshot(): readonly ConfigPublicationWorkerProcess[] { return [...this.owned.keys()]; }

  /** Retired members may already be draining; they never enter serving admission. */
  async recoverRetiredWorkers(retirement: PublicationRetirement): Promise<readonly ServingConfigWorker[]> {
    const workers: ServingConfigWorker[] = [];
    for (const member of retirement.members) {
      if (retirement.evidence.some(item => item.member_id === member.identity.worker_instance_id && item.exit_state === 'confirmed')) {
        this.endRequestLogOwner(member.identity.worker_instance_id, member.boot_nonce);
        continue;
      }
      const key = identityKey(member.identity);
      let adapter = this.adapters.get(key);
      if (adapter === undefined) {
        const descriptorPath = join(this.options.runtimeWorkersDirectory, `${member.identity.worker_instance_id}.json`);
        try {
          const seed = deriveWorkerSupervisionSeed(this.options.rootKey, member.identity.master_generation,
            member.identity.worker_instance_id, member.identity.worker_slot);
          const credential = deriveWorkerSupervisionCredential(seed, member.boot_nonce);
          const descriptor = parseWorkerDescriptor(JSON.parse(await readFile(descriptorPath, 'utf8')), credential);
          if (identityKey(descriptor) !== key || descriptor.boot_nonce !== member.boot_nonce || descriptor.pid !== member.pid
            || descriptor.master_control_port !== this.options.masterControlPort
            || descriptor.revision !== member.revision || descriptor.content_hash !== member.content_hash
            || descriptor.plugin_catalog_hash !== member.plugin_catalog_hash || descriptor.private_port !== member.private_port
            || canonicalJson(descriptor.evidence.message?.publication ?? null) !== canonicalJson(member.publication)) continue;
          if (member.guard !== null) {
            const held = descriptor.lifetime_guard;
            if (held === undefined) continue;
            const {held: _held, ...facts} = held;
            if (canonicalJson(facts) !== canonicalJson(member.guard)) continue;
            const probe = probeExistingProcessLifetimeGuard(facts);
            if (probe.kind === 'confirmed') {
              this.endRequestLogOwner(member.identity.worker_instance_id, member.boot_nonce);
              probe.fence.close();
            }
            if (probe.kind !== 'live') continue;
          } else if (process.platform !== 'win32' && this.options.processIdentity === undefined) continue;
          const client = this.clientFor(member.identity, this.options.authority, {...this.options.client,
            authority: this.options.authority, credential, baseUrl: `http://127.0.0.1:${descriptor.control_port}`});
          const status = await client.attach();
          if (status.boot_nonce !== member.boot_nonce || status.pid !== member.pid
            || status.revision !== member.revision || status.content_hash !== member.content_hash
            || status.plugin_catalog_hash !== member.plugin_catalog_hash || status.private_port !== member.private_port
            || canonicalJson(status.evidence.message?.publication ?? null) !== canonicalJson(member.publication)
            || !['serving','draining'].includes(status.phase)) { client.disconnect(); continue; }
          adapter = new SupervisedConfigWorkerProcessAdapter({identity: member.identity, descriptorPath,
            supervisionSeed: seed, pid: member.pid, client: {...this.options.client, authority: this.options.authority},
            readyClient: client,
            clientFor: options => this.clientFor(member.identity, options.authority, options),
            processIdentity: this.options.processIdentity, kernelBootId: this.kernelBootId});
          await adapter.initialization;
          this.identities.add(key); this.adapters.set(key, adapter); this.owned.set(adapter, {process: adapter});
          this.bindUnavailable(adapter); this.bindExit(adapter);
        } catch { adapter?.disconnect(); continue; }
      }
      workers.push({process: adapter, boot_nonce: member.boot_nonce, revision: member.revision,
        content_hash: member.content_hash, plugin_catalog_hash: member.plugin_catalog_hash,
        private_port: member.private_port, publication: member.publication});
    }
    return workers;
  }

  /** A missing RPC endpoint is not exit proof: authenticate persisted identities and probe the OS. */
  async confirmPreviousWorkersExited(registry: AdmissionRegistryStatus, replacements: readonly ServingConfigWorker[]): Promise<boolean> {
    const mutationId = replacements[0]?.publication?.mutation_id;
    if (mutationId === undefined || this.options.retirementRepository === undefined) return false;
    const retirement = await this.options.retirementRepository.getPublicationRetirement(mutationId);
    if (retirement === null) return false;
    return (await this.provePublicationRetirement(registry, retirement)).kind === 'confirmed';
  }

  /**
   * A new attempt is allowed only after every prior target has a durable exact exit fence.
   * This covers both a frozen serving set and pre-ready allocations that never wrote one.
   */
  async confirmActivePublicationExited(active: import('../config-storage/repository-types').ActiveConfigurationPublication): Promise<boolean> {
    const repository = this.options.retirementRepository;
    if (repository === undefined) return false;
    const mutationId = active.operation.mutation_id;
    const set = await repository.getPublicationServingSet(mutationId, active.operation.drain_recovery_generation);
    if (set !== null) {
      if (set.workers.length !== active.targets.length) return false;
      for (const member of set.workers) {
        const target = active.targets.find(target => target.worker_slot === member.identity.worker_slot);
        if (target === undefined || member.publication?.mutation_id !== active.operation.mutation_id
          || member.publication.attempt_no !== target.attempt_no || member.publication.drain_recovery_generation !== target.drain_recovery_generation
          || member.revision !== active.snapshot.revision || member.content_hash !== active.snapshot.content_hash) return false;
        const instance = member.identity.worker_instance_id;
        let fence: import('../supervision/process-lifetime-guard').ProcessLifetimeRetirementFence | undefined;
        try {
          const launch = this.options.launchRepository === undefined ? null
            : await this.options.launchRepository.getWorkerLaunch(instance);
          // A freed guard and a prior physical-exit row are not cleanup proof. Only a
          // durable launch settlement or the signed stopped descriptor proves cleanup.
          const launchSettled = launch !== null && launch.exited && launch.cleanup_released;
          if (!launchSettled) {
            const raw: unknown = JSON.parse(await readFile(join(this.options.runtimeWorkersDirectory, `${instance}.json`), 'utf8'));
            const seed = deriveWorkerSupervisionSeed(this.options.rootKey, member.identity.master_generation, member.identity.worker_instance_id, member.identity.worker_slot);
            const descriptor = parseWorkerDescriptor(raw, deriveWorkerSupervisionCredential(seed, member.boot_nonce));
            const message = descriptor.evidence.message;
            if (identityKey(descriptor) !== identityKey(member.identity) || descriptor.boot_nonce !== member.boot_nonce
              || descriptor.revision !== member.revision || descriptor.content_hash !== member.content_hash
              || descriptor.plugin_catalog_hash !== member.plugin_catalog_hash || descriptor.private_port !== member.private_port
              || message === undefined || !('publication' in message) || canonicalJson(message.publication) !== canonicalJson(member.publication)) return false;
            const cleanup = descriptor.cleanup;
            if (descriptor.phase !== 'stopped' || cleanup === undefined || cleanup.cleanup_state !== 'success'
              || cleanup.revision !== active.snapshot.revision || cleanup.content_hash !== active.snapshot.content_hash
              || cleanup.plugin_catalog_hash !== active.plugin_catalog_hash
              || canonicalJson(cleanup.publication) !== canonicalJson(member.publication)) return false;
            if (member.guard !== null) {
              const held = descriptor.lifetime_guard;
              if (held === undefined) return false;
              const { held: _held, ...facts } = held;
              if (canonicalJson(facts) !== canonicalJson(member.guard)) return false;
              const saved = this.retirementProofFences.get(instance);
              const proof = saved === undefined ? probeExistingProcessLifetimeGuard(member.guard)
                : saved.isCurrent() ? { kind: 'confirmed' as const, fence: saved } : { kind: 'unknown' as const };
              if (proof.kind !== 'confirmed') return false;
              fence = proof.fence; this.retirementProofFences.set(instance, fence);
            } else if (process.platform === 'win32') {
              if (member.kernel_boot_id !== await this.kernelBootId()) return false;
              const proof = await (this.options.processIdentity?.probeInstance ?? probeProcessInstance)(descriptor.pid, instance);
              if (proof !== 'dead' && proof !== 'mismatch') return false;
            } else return false;
          }
          this.endRequestLogOwner(instance, member.boot_nonce);
          // Settle the exact attempt in both ledgers before the serving-set row. Candidate
          // evidence is only meaningful while the owner can still host a candidate.
          if (target.attempt_no > 0 && active.operation.state !== 'draining') {
            await repository.recordPublicationCandidateExit(mutationId, active.operation.committed_revision,
              target.worker_slot, target.attempt_no, { kind: 'exited', cleanup: 'released' }, Date.now());
          }
          if (launch !== null) {
            await this.options.launchRepository!.recordWorkerLaunchExit(instance,
              { kind: 'exited', cleanup: 'released' }, Date.now());
          }
          await repository.confirmPublicationServingMemberExit(active.operation.mutation_id, set.generation, instance);
          this.retiredInstanceIds.add(instance);
          fence?.close(); this.retirementProofFences.delete(instance);
        } catch { return false; }
      }
      return true;
    }
    // No serving set was frozen yet. The exact durable allocation facts are the
    // authority; an empty unsettled list is not settlement proof (admitted live
    // processes and already settled intents are absent from it).
    const outstanding = (await repository.getOutstandingPublicationCandidates())
      .filter(item => item.mutation_id === mutationId && item.attempt_no > 0);
    if (outstanding.length > 0 && active.operation.state === 'draining') return false;
    const launchRepository = this.options.launchRepository;
    if (outstanding.length > 0 && launchRepository === undefined) return false;
    for (const item of outstanding) {
      const target = active.targets.find(target => target.worker_slot === item.worker_slot
        && target.attempt_no === item.attempt_no);
      if (target === undefined) return false;
      const allocation: WorkerLaunchAllocation = { mutation_id: mutationId,
        worker_slot: item.worker_slot, attempt_no: item.attempt_no };
      const facts = await launchRepository!.getWorkerLaunchAllocationFacts(allocation);
      if (facts === null) return false;
      if (facts.settled) {
        if (facts.launch?.exited) await this.endLaunchRequestLogOwner(facts.launch);
        continue;
      }
      if (facts.launch === null) {
        // Only an intent-free reservation is the atomic proof that no child was forked.
        if (facts.reserved_at === null) return false;
        try {
          await launchRepository!.fenceWorkerLaunchNotStarted(
            mutationId, item.worker_slot, item.attempt_no, Date.now());
          await repository.recordPublicationCandidateExit(mutationId, active.operation.committed_revision,
            item.worker_slot, item.attempt_no, { kind: 'not_started' }, Date.now());
        } catch { return false; }
        continue;
      }
      // Admitted occupancy is legal serving; a generic reserved/exited flag without
      // cleanup is not exit proof. Only the signed cleanup + original guard may settle it.
      if (facts.admitted_at !== null || facts.launch.admitted) return false;
      if (!await this.proveWorkerLaunchExit(facts.launch, active)) return false;
      try {
        await repository.recordPublicationCandidateExit(mutationId, active.operation.committed_revision,
          item.worker_slot, item.attempt_no, { kind: 'exited', cleanup: 'released' }, Date.now());
      } catch { return false; }
    }
    return true;
  }

  /**
   * Debt-only pass for the serialized recovery/publication queue: settle durable launch
   * debt from fresh signed evidence without forking or terminating anything. Legal
   * members of the freshly read admission registry are skipped, never released.
   */
  async settleWorkerLaunchDebt(registry: AdmissionRegistryStatus): Promise<WorkerLaunchDebtSettlement> {
    const repository = this.options.launchRepository;
    if (repository === undefined) throw new Error('worker launch intent storage is unavailable');
    const legal = new Set(([registry.active, registry.prepared, ...registry.retired]
      .flatMap(set => set === null ? [] : parseAdmissionSet(set).workers))
      .map(worker => identityKey({
        master_generation: worker.master_generation,
        worker_instance_id: worker.worker_instance_id,
        worker_slot: worker.worker_slot,
      })));
    const released: ConfigProcessIdentity[] = [];
    const fenced: WorkerLaunchAllocation[] = [];
    const unknown: (DurableWorkerLaunch | WorkerLaunchAllocation)[] = [];
    for (const entry of await repository.getWorkerLaunchInventory()) {
      if (entry.kind === 'reservation') {
        // beginWorkerAttempt always writes the reservation; fencing is only possible
        // while that exact attempt is still the current open owner.
        try {
          await repository.fenceWorkerLaunchNotStarted(entry.allocation.mutation_id,
            entry.allocation.worker_slot, entry.allocation.attempt_no, Date.now());
          fenced.push(entry.allocation);
        } catch (error) {
          if (classifyRecoveryError(error) === 'fatal') throw error;
          unknown.push(entry.allocation);
        }
        continue;
      }
      const { launch } = entry;
      if (launch.exited && !launch.not_started) await this.endLaunchRequestLogOwner(launch);
      if (legal.has(identityKey(launch.identity))) continue;
      if (launch.not_started || (launch.exited && launch.cleanup_released)) continue;
      if (await this.proveStandaloneWorkerLaunchExit(launch, 'success')) {
        await repository.recordWorkerLaunchExit(launch.identity.worker_instance_id,
          { kind: 'exited', cleanup: 'released' }, Date.now());
        this.retiredInstanceIds.add(launch.identity.worker_instance_id);
        released.push(launch.identity);
      } else {
        if (launch.admitted && launch.allocation === null && !launch.capacity_reclaimed) {
          const proof = probeExistingProcessLifetimeGuard(launch.guard);
          if (proof.kind === 'confirmed') {
            try {
              if (proof.fence.isCurrent()) {
                await this.endLaunchRequestLogOwner(launch);
                await repository.recordWorkerLaunchExit(launch.identity.worker_instance_id,
                  { kind: 'exited', cleanup: 'unknown' }, Date.now());
                await repository.recordWorkerLaunchCapacityReclaimed(launch.identity.worker_instance_id,
                  proof.fence.facts, Date.now());
              }
            } finally { proof.fence.close(); }
          }
        }
        // Capacity proof does not settle cleanup debt or release a publication attempt.
        unknown.push(launch);
      }
    }
    return { released, fenced, unknown };
  }

  /** Physical capacity only; a terminal cleanup failure remains a failure. */
  async reclaimExitedWorkerLaunchCapacity(launch: DurableWorkerLaunch): Promise<boolean> {
    return launch.admitted && launch.exited && !launch.cleanup_released && !launch.capacity_reclaimed
      && await this.proveStandaloneWorkerLaunchExit(launch, 'failed');
  }

  private descriptorMatchesWorkerLaunch(
    launch: DurableWorkerLaunch,
    descriptor: ReturnType<typeof parseWorkerDescriptor>,
    publication: NonNullable<WorkerExitEvidence['terminalDrain']>['publication'],
  ): boolean {
    if (identityKey(descriptor) !== identityKey(launch.identity)) return false;
    if (descriptor.lifetime_guard === undefined) {
      if (process.platform !== 'win32') return false;
    } else {
      const { held: _held, ...facts } = descriptor.lifetime_guard;
      if (canonicalJson(facts) !== canonicalJson(launch.guard)) return false;
    }
    return launch.allocation === null ? publication === null
      : launch.identity.worker_slot === launch.allocation.worker_slot && publication !== null
        && publication.mutation_id === launch.allocation.mutation_id
        && publication.attempt_no === launch.allocation.attempt_no;
  }

  /** Unlike publication-attempt proof this does not need a live active snapshot. */
  private async proveStandaloneWorkerLaunchExit(launch: DurableWorkerLaunch, cleanupState: 'success' | 'failed'): Promise<boolean> {
    let descriptor: ReturnType<typeof parseWorkerDescriptor>;
    try {
      const raw: unknown = JSON.parse(await readFile(join(this.options.runtimeWorkersDirectory,
        `${launch.identity.worker_instance_id}.json`), 'utf8'));
      const hint = parseWorkerDescriptorHint(raw);
      if (hint.master_generation !== launch.identity.master_generation
        || hint.worker_instance_id !== launch.identity.worker_instance_id
        || hint.worker_slot !== launch.identity.worker_slot) return false;
      const seed = deriveWorkerSupervisionSeed(this.options.rootKey, hint.master_generation,
        hint.worker_instance_id, hint.worker_slot);
      descriptor = parseWorkerDescriptor(raw, deriveWorkerSupervisionCredential(seed, hint.boot_nonce));
    } catch { return false; }
    const cleanup = descriptor.cleanup;
    if (descriptor.phase !== 'stopped' || cleanup === undefined || cleanup.cleanup_state !== cleanupState) return false;
    if (identityKey(descriptor) !== identityKey(launch.identity)) return false;
    if (descriptor.lifetime_guard === undefined) {
      if (process.platform !== 'win32') return false;
    } else {
      const { held: _held, ...facts } = descriptor.lifetime_guard;
      if (canonicalJson(facts) !== canonicalJson(launch.guard)) return false;
    }
    if (launch.allocation !== null) {
      if (launch.identity.worker_slot !== launch.allocation.worker_slot
        || cleanup.publication === null
        || cleanup.publication.mutation_id !== launch.allocation.mutation_id
        || cleanup.publication.attempt_no !== launch.allocation.attempt_no) return false;
    }
    // A prospective launch can shut down before emitting config-ready. Its signed
    // cleanup and matching lifetime guard are the proof for an unadmitted launch.
    if (cleanupState === 'failed' || (launch.admitted && launch.allocation === null && cleanup.publication !== null)) {
      const message = descriptor.evidence.message;
      if (message === undefined || !('revision' in message) || identityKey(message) !== identityKey(launch.identity)
        || message.pid !== descriptor.pid || message.boot_nonce !== descriptor.boot_nonce
        || message.revision !== cleanup.revision || descriptor.revision !== cleanup.revision
        || message.content_hash !== cleanup.content_hash || descriptor.content_hash !== cleanup.content_hash
        || message.plugin_catalog_hash !== cleanup.plugin_catalog_hash || descriptor.plugin_catalog_hash !== cleanup.plugin_catalog_hash
        || canonicalJson(message.publication) !== canonicalJson(cleanup.publication)) return false;
    }
    if (descriptor.lifetime_guard !== undefined) {
      const proof = probeExistingProcessLifetimeGuard(launch.guard);
      if (proof.kind !== 'confirmed') return false;
      try {
        if (cleanupState === 'failed') {
          const repository = this.options.launchRepository;
          if (repository === undefined || !proof.fence.isCurrent()) return false;
          await repository.recordWorkerLaunchCapacityReclaimed(launch.identity.worker_instance_id, proof.fence.facts, Date.now());
        }
        this.endRequestLogOwner(launch.identity.worker_instance_id, descriptor.boot_nonce);
        return true;
      } finally { proof.fence.close(); }
    }
    if (cleanupState === 'failed' || process.platform !== 'win32') return false;
    const proof = await (this.options.processIdentity?.probeInstance ?? probeProcessInstance)(
      descriptor.pid, launch.identity.worker_instance_id);
    if (proof === 'dead' || proof === 'mismatch') this.endRequestLogOwner(launch.identity.worker_instance_id, descriptor.boot_nonce);
    return proof === 'dead' || proof === 'mismatch';
  }

  /**
   * Proves one durable launch intent exited with signed cleanup for this publication
   * attempt. A freed guard is physical exit only; the signed stopped descriptor is the
   * cleanup proof, and both must match the intent's identity before recording `released`.
   */
  private async proveWorkerLaunchExit(
    launch: DurableWorkerLaunch,
    active: import('../config-storage/repository-types').ActiveConfigurationPublication,
  ): Promise<boolean> {
    const repository = this.options.launchRepository;
    if (repository === undefined) return false;
    if (launch.not_started) return true;
    const allocation = launch.allocation;
    if (allocation === null || allocation.mutation_id !== active.operation.mutation_id) return false;
    if (launch.exited && launch.cleanup_released) {
      await this.endLaunchRequestLogOwner(launch);
      this.retiredInstanceIds.add(launch.identity.worker_instance_id); return true;
    }
    let descriptor: ReturnType<typeof parseWorkerDescriptor>;
    try {
      const raw: unknown = JSON.parse(await readFile(join(this.options.runtimeWorkersDirectory, `${launch.identity.worker_instance_id}.json`), 'utf8'));
      const hint = parseWorkerDescriptorHint(raw);
      if (hint.master_generation !== launch.identity.master_generation
        || hint.worker_instance_id !== launch.identity.worker_instance_id
        || hint.worker_slot !== launch.identity.worker_slot) return false;
      const seed = deriveWorkerSupervisionSeed(this.options.rootKey, hint.master_generation, hint.worker_instance_id, hint.worker_slot);
      descriptor = parseWorkerDescriptor(raw, deriveWorkerSupervisionCredential(seed, hint.boot_nonce));
    } catch { return false; }
    const cleanup = descriptor.cleanup;
    const publication = {
      mutation_id: allocation.mutation_id, attempt_no: allocation.attempt_no,
      drain_recovery_generation: active.operation.drain_recovery_generation,
    };
    if (descriptor.phase !== 'stopped' || cleanup === undefined || cleanup.cleanup_state !== 'success'
      || cleanup.revision !== active.snapshot.revision || cleanup.content_hash !== active.snapshot.content_hash
      || cleanup.plugin_catalog_hash !== active.plugin_catalog_hash
      || canonicalJson(cleanup.publication) !== canonicalJson(publication)) return false;
    let guardProven = false;
    if (descriptor.lifetime_guard !== undefined) {
      const { held: _held, ...facts } = descriptor.lifetime_guard;
      if (canonicalJson(facts) !== canonicalJson(launch.guard)) return false;
      const proof = probeExistingProcessLifetimeGuard(launch.guard);
      if (proof.kind === 'live') return false;
      if (proof.kind !== 'confirmed') return false;
      proof.fence.close();
      guardProven = true;
    }
    if (!guardProven) {
      if (process.platform !== 'win32') return false;
      const proof = await (this.options.processIdentity?.probeInstance ?? probeProcessInstance)(descriptor.pid, launch.identity.worker_instance_id);
      if (proof !== 'dead' && proof !== 'mismatch') return false;
    }
    this.endRequestLogOwner(launch.identity.worker_instance_id, descriptor.boot_nonce);
    await repository.recordWorkerLaunchExit(launch.identity.worker_instance_id, { kind: 'exited', cleanup: 'released' }, Date.now());
    this.retiredInstanceIds.add(launch.identity.worker_instance_id);
    return true;
  }

  /** Authority is the frozen durable members, never every historical JSON file. */
  async provePublicationRetirement(registry: AdmissionRegistryStatus, retirement: PublicationRetirement): Promise<{
    readonly kind: 'confirmed' | 'stopped'; readonly retirement: PublicationRetirement;
  }> {
    const repository = this.options.retirementRepository;
    if (repository === undefined || registry.prepared !== null) return { kind: 'stopped', retirement };
    const memberKeys = new Set(retirement.members.map(member => this.admissionWorkerKey(member.identity, member.boot_nonce,
      member.private_port, member.revision, member.content_hash, member.plugin_catalog_hash)));
    if (registry.retired.some(set => set.workers.some(worker => !memberKeys.has(this.admissionWorkerKey(worker,
      worker.boot_nonce, worker.private_port, set.revision, set.content_hash, set.plugin_catalog_hash))))) {
      return { kind: 'stopped', retirement };
    }
    let current = retirement;
    for (const member of retirement.members) {
      const saved = current.evidence.find(item => item.member_id === member.identity.worker_instance_id)!;
      if (saved.exit_state === 'confirmed') {
        this.endRequestLogOwner(member.identity.worker_instance_id, member.boot_nonce);
        continue;
      }
      let exit: 'live' | 'confirmed' | 'unknown' = 'unknown';
      let cleanup: 'success' | 'failed' | 'unknown' = 'unknown';
      let exitDeadline: { readonly boot_id: string; readonly exit_deadline_ns: string } | undefined;
      let fence: import('../supervision/process-lifetime-guard').ProcessLifetimeRetirementFence | undefined;
      try {
        const path = join(this.options.runtimeWorkersDirectory, `${member.identity.worker_instance_id}.json`);
        const raw: unknown = JSON.parse(await readFile(path, 'utf8'));
        const seed = deriveWorkerSupervisionSeed(this.options.rootKey, member.identity.master_generation,
          member.identity.worker_instance_id, member.identity.worker_slot);
        const descriptor = parseWorkerDescriptor(raw, deriveWorkerSupervisionCredential(seed, member.boot_nonce));
        if (identityKey(descriptor) !== identityKey(member.identity) || descriptor.boot_nonce !== member.boot_nonce
          || descriptor.revision !== member.revision || descriptor.content_hash !== member.content_hash
          || descriptor.plugin_catalog_hash !== member.plugin_catalog_hash || descriptor.private_port !== member.private_port) {
          throw new Error('retirement descriptor does not match durable member');
        }
        const terminal = descriptor.evidence.message;
        if ((terminal?.status === 'worker-drained' || terminal?.status === 'worker-drain-failed')
          && terminal.drain_id === member.drain_id && terminal.boot_id === member.deadline_boot_id
          && samePublicationIdentity(terminal.publication, member.publication)) {
          exitDeadline = terminal;
          cleanup = terminal.cleanup_state === 'success' || terminal.cleanup_state === 'failed' ? terminal.cleanup_state : 'unknown';
        }
        if (member.guard !== null) {
          const held = descriptor.lifetime_guard;
          if (held === undefined) throw new Error('retirement descriptor lifetime guard is missing');
          const { held: _held, ...facts } = held;
          if (canonicalJson(facts) !== canonicalJson(member.guard)) throw new Error('retirement lifetime guard mismatch');
          const savedFence = this.retirementProofFences.get(member.identity.worker_instance_id);
          const proof = savedFence === undefined ? probeExistingProcessLifetimeGuard(member.guard)
            : savedFence.isCurrent() ? { kind: 'confirmed' as const, fence: savedFence } : { kind: 'unknown' as const, reason: 'replaced' as const };
          exit = proof.kind === 'confirmed' ? 'confirmed' : proof.kind === 'live' ? 'live' : 'unknown';
          if (proof.kind === 'confirmed') { fence = proof.fence; this.retirementProofFences.set(member.identity.worker_instance_id, fence); }
        } else if (process.platform === 'win32') {
          // Native Windows retains only its same-host exact identity path. A different
          // boot/domain cannot be turned into proof by a recycled numeric PID.
          if (member.deadline_boot_id !== await this.kernelBootId()) throw new Error('retirement clock domain mismatch');
          const proof = await (this.options.processIdentity?.probeInstance ?? probeProcessInstance)(descriptor.pid, member.identity.worker_instance_id);
          exit = proof === 'dead' || proof === 'mismatch' ? 'confirmed' : proof === 'exact' ? 'live' : 'unknown';
        }
      } catch { /* missing, malformed, invalid MAC or untrusted guard stays unknown */ }
      if (exit === 'confirmed') this.endRequestLogOwner(member.identity.worker_instance_id, member.boot_nonce);
      try {
        current = await repository.recordPublicationRetirementEvidence(retirement.mutation_id,
          member.identity.worker_instance_id, exit, cleanup, Date.now(), exitDeadline);
      } finally {
        // Once this durable irreversible identity fence exists, the old identity can
        // never be re-admitted; release the native probe descriptor after the write.
        if (current.evidence.find(item => item.member_id === member.identity.worker_instance_id)?.exit_state === 'confirmed') {
          this.retiredInstanceIds.add(member.identity.worker_instance_id);
          fence?.close();
          this.retirementProofFences.delete(member.identity.worker_instance_id);
        }
      }
    }
    if (current.evidence.some(item => item.exit_state !== 'confirmed')) {
      current = await repository.stopPublicationRetirement(retirement.mutation_id, 'exit_unknown', Date.now());
      return { kind: 'stopped', retirement: current };
    }
    return { kind: 'confirmed', retirement: current };
  }

  owns(process: ConfigPublicationWorkerProcess): boolean { return this.owned.has(process); }

  lookupExactControlSession(identity: SupervisedWorkerAdmissionIdentity): SupervisedWorkerControlSession | null {
    const process = this.adapters.get(identityKey(identity));
    if (process === undefined || !this.owned.has(process) || !this.committed.has(process)
      || process.bootNonce !== identity.boot_nonce || process.controlState !== 'attached') return null;
    const client = [...this.clients.entries()].find(([key, entry]) =>
      key.startsWith(`${identityKey(identity)}:`) && entry.bootNonce === identity.boot_nonce)?.[1].client;
    const status = client?.cachedStatus ?? process.cachedStatus;
    if (status === null || status.phase !== 'serving' || status.frozen
      || status.master_generation !== identity.master_generation
      || status.worker_instance_id !== identity.worker_instance_id || status.worker_slot !== identity.worker_slot
      || status.boot_nonce !== identity.boot_nonce || status.private_port !== identity.private_port
      || status.revision !== identity.revision || status.content_hash !== identity.content_hash
      || status.plugin_catalog_hash !== identity.plugin_catalog_hash) return null;
    const credential = process.supervisionCredential;
    if (credential === null) return null;
    return {
      process, credential, get controlState() { return process.controlState; },
      status: () => process.status(),
      runtimeSnapshot: (signal) => process.runtimeSnapshot(signal),
    };
  }

  /**
   * Independent deep-frozen copy of a worker-signed status, memoized by the source object
   * identity so repeated facts reuse one clone instead of re-copying a whole status on
   * every read. The source snapshot is never frozen or exposed directly.
   */
  private frozenStatusCopy(status: WorkerStatusPayload): WorkerStatusPayload {
    const cached = this.frozenStatusCopies.get(status);
    if (cached !== undefined) return cached;
    const copy = deepFreeze(structuredClone(status));
    this.frozenStatusCopies.set(status, copy);
    return copy;
  }

  /**
   * Host-private, read-only physical-session facts for one exact supervised worker.
   *
   * Returns null unless the exact identity is owned and every physical fact matches: the
   * boot nonce, the Host-private credential role/instance/nonce, the captured OS identity
   * (pid + processInstanceId) and the latest worker-signed status identity. It deliberately
   * does not require `committed` or a serving phase, so an uncommitted candidate stays
   * readable; the existing `lookupExactControlSession` gate is untouched. A real physical
   * exit recorded in `exitHistory` returns null even though the caller's retirement
   * settlement rules are unchanged. No database, network, status RPC, or OS probe is
   * performed and no ownership is mutated.
   *
   * The returned `credential`, `captured` and `status` are independent copies (the status
   * is deep-frozen) so mutating either the fact or the worker's own base state cannot
   * corrupt the other; only the `process` reference and the already-frozen
   * `configurationTarget` are shared.
   */
  lookupPhysicalSession(input: ConfigProcessIdentity & { readonly boot_nonce: string }): SupervisedWorkerPhysicalSession | null {
    const process = this.adapters.get(identityKey(input));
    if (process === undefined || !this.owned.has(process)) return null;
    if (process.bootNonce !== input.boot_nonce) return null;
    // A real physical exit is never a live physical session, even when drain/cleanup
    // settlement still considers the recorded exit evidence unusable.
    if (this.exitHistory.has(process)) return null;
    const credential = process.supervisionCredential;
    if (credential === null || credential.identity.role !== 'worker'
      || credential.identity.process_instance_id !== input.worker_instance_id
      || credential.identity.boot_nonce !== input.boot_nonce) return null;
    const captured = process.capturedProcessIdentity;
    if (captured === null || captured.pid !== process.pid
      || captured.processInstanceId !== input.worker_instance_id) return null;
    const status = process.latestSignedStatus;
    if (status === null || status.role !== 'worker'
      || status.master_generation !== input.master_generation
      || status.worker_instance_id !== input.worker_instance_id
      || status.worker_slot !== input.worker_slot || status.boot_nonce !== input.boot_nonce
      || status.pid !== process.pid) return null;
    const frozenStatus = this.frozenStatusCopy(status);
    return Object.freeze({
      process,
      credential: importSupervisionCredential(serializeSupervisionCredential(credential)),
      origin: process.origin, pid: process.pid, controlState: process.controlState,
      committed: this.committed.has(process),
      captured: Object.freeze({
        pid: captured.pid, startToken: captured.startToken,
        executable: captured.executable, processInstanceId: captured.processInstanceId,
      }),
      status: frozenStatus,
      phase: frozenStatus.phase, frozen: frozenStatus.frozen, revision: frozenStatus.revision,
      content_hash: frozenStatus.content_hash, plugin_catalog_hash: frozenStatus.plugin_catalog_hash,
      configurationTarget: process.configurationTarget,
    });
  }

  pids(): readonly number[] { return [...this.owned.keys()].map((process) => process.pid); }

  subscribeExit(listener: (process: ConfigPublicationWorkerProcess, evidence: WorkerExitEvidence) => void): () => void {
    this.exitListeners.add(listener);
    return () => { this.exitListeners.delete(listener); };
  }

  async shutdownAll(): Promise<readonly ProcessCleanupResult[]> {
    const processes = this.snapshot();
    const errors: unknown[] = [];
    let results: readonly ProcessCleanupResult[] = [];
    try {
      await this.shutdownOwned();
      // Durable exit/cleanup facts are part of shutdown: wait for every write started by
      // exit listeners, without turning a rejected write into a cached success.
      const entries = [...this.launchExitStates.values()];
      const settled = await Promise.allSettled(entries.map((entry) => entry.written));
      const failures: unknown[] = [...this.launchExitFailures.values()].map((failure) => failure.error);
      for (const result of settled) if (result.status === 'rejected') failures.push(result.reason);
      if (failures.length > 0) {
        // Keep both the entries and the first-failure facts so a repeated shutdown cannot
        // turn a previously failed durable write into success.
        throw new AggregateError(failures, 'worker launch exit fact write failed');
      }
      this.launchExitStates.clear();
      this.launchExitFailures.clear();
      // Evidence is paired per process object, never re-associated by PID.
      results = processes.map((process) => ({ process, exitEvidence: this.exitHistory.get(process) ?? null }));
    } catch (error) { errors.push(error); }
    finally {
      for (const { client } of [...this.clients.values()]) {
        try { client.disconnect(false); } catch (error) { errors.push(error); }
      }
      this.clients.clear();
      for (const process of this.snapshot()) {
        try { this.disconnectProcesses([process]); } catch (error) { errors.push(error); }
      }
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, 'worker shutdown cleanup failed');
    return results;
  }

  disconnectAll(): void {
    for (const { process } of this.owned.values()) {
      // Registered workers are never OS-force-killed here, and ownership is never
      // released: a later real child exit must still converge ownership per process
      // object instead of being masked or escaped by a disconnect.
      process.disconnect();
    }
    for (const entry of this.clients.values()) entry.client.disconnect();
    this.notifyEligibilityChange();
  }

  async markCommitted(processes: readonly ConfigPublicationWorkerProcess[]): Promise<void> {
    // Memory first: an actually admitted group must be protected from a stop decision
    // even if the durable admitted fact cannot be written in time.
    let changed = false;
    const committed: ConfigPublicationWorkerProcess[] = [];
    for (const process of processes) {
      if (this.owned.has(process) && !this.committed.has(process)) {
        this.committed.add(process);
        committed.push(process);
        changed = true;
      }
    }
    if (changed) this.notifyEligibilityChange();
    const repository = this.options.launchRepository;
    if (repository === undefined) return;
    for (const process of processes) {
      // An adopted pre-launch-ledger worker has no intent; never rebuild guard trust
      // or invent a launch row from adoption. Only an existing intent is confirmed.
      if (!this.owned.has(process) || await repository.getWorkerLaunch(process.identity.worker_instance_id) === null) continue;
      await repository.recordWorkerLaunchAdmitted(process.identity.worker_instance_id, Date.now());
    }
  }

  disconnectProcesses(processes: readonly ConfigPublicationWorkerProcess[]): void {
    const wanted = new Set(processes);
    for (const { process } of this.owned.values()) if (wanted.has(process)) process.disconnect();
    this.notifyEligibilityChange();
  }

  async discardConfirmedUncommitted(target: AdmissionSet): Promise<void> {
    const expected = new Set(target.workers.map((worker) => JSON.stringify([
      target.master_generation, worker.worker_instance_id, worker.worker_slot, worker.boot_nonce,
    ])));
    const candidates = [...this.owned.values()].filter(({ process }) => expected.has(JSON.stringify([
      process.identity.master_generation, process.identity.worker_instance_id, process.identity.worker_slot, process.bootNonce,
    ])));
    for (const { process } of candidates) {
      if (process.origin !== 'spawned') {
        await process.terminate('graceful');
        // Adopted discard needs OS exit proof; an unproven exit keeps ownership with the
        // caller and surfaces as the existing worker_exit_unconfirmed failure.
        if (await this.waitForExactExit(process) === null) {
          throw new SupervisedConfigWorkerFactoryError('worker_exit_unconfirmed', 'confirmed uncommitted worker exit is unknown');
        }
        continue;
      }
      try { await process.terminate('graceful'); } catch { /* force below */ }
      let exit = await this.waitForExactExit(process);
      if (exit === null) {
        try { await process.terminate('force'); } catch { /* retain ownership */ }
        exit = await this.waitForExactExit(process);
      }
      if (exit === null) {
        throw new SupervisedConfigWorkerFactoryError('worker_exit_unconfirmed', 'confirmed uncommitted worker exit is unknown');
      }
    }
  }

  /** Old ingress identities must never be re-admitted after an ingress boot change. */
  async retireForIngressBootChange(request?: IngressBootWorkerCleanupRequest): Promise<IngressBootWorkerCleanupResult> {
    const exited: ConfigProcessIdentity[] = [];
    const spawnedExitUnconfirmed: ConfigProcessIdentity[] = [];
    const adoptedExitUnknown: ConfigProcessIdentity[] = [];
    if (request === undefined) return this.ingressBootCleanupResult('retryable', 'registry_unavailable', exited, spawnedExitUnconfirmed, adoptedExitUnknown);

    let protectedWorkers: Set<string>;
    let registryIdentity: string;
    try {
      ({ protectedWorkers, registryIdentity } = this.admissionRegistrySnapshot(request.registry));
    } catch {
      return this.ingressBootCleanupResult('retryable', 'registry_unavailable', exited, spawnedExitUnconfirmed, adoptedExitUnknown);
    }
    for (const { process } of [...this.owned.values()]) {
      const workerKey = this.ownedAdmissionWorkerKey(process);
      if (workerKey === null) {
        return this.ingressBootCleanupResult('retryable', 'worker_facts_unavailable', exited, spawnedExitUnconfirmed, adoptedExitUnknown);
      }
      if (protectedWorkers.has(workerKey)) continue;

      const fresh = await this.confirmUnchangedRegistry(request.getFreshRegistry, registryIdentity);
      if (fresh !== null) {
        return this.ingressBootCleanupResult('retryable', fresh, exited, spawnedExitUnconfirmed, adoptedExitUnknown);
      }
      if (process.origin !== 'spawned') {
        try { await process.terminate('graceful'); } catch { /* cleanup debt remains owned and retryable by the caller */ }
        if (await this.waitForExactExit(process) === null) adoptedExitUnknown.push(process.identity);
        else exited.push(process.identity);
        continue;
      }
      try { await process.terminate('graceful'); } catch { /* force below */ }
      let exit = await this.waitForExactExit(process);
      if (exit === null) {
        const beforeForce = await this.confirmUnchangedRegistry(request.getFreshRegistry, registryIdentity);
        if (beforeForce !== null) {
          spawnedExitUnconfirmed.push(process.identity);
          return this.ingressBootCleanupResult('retryable', beforeForce, exited, spawnedExitUnconfirmed, adoptedExitUnknown);
        }
        try { await process.terminate('force'); } catch { /* ownership is retained */ }
        exit = await this.waitForExactExit(process);
      }
      if (exit === null) {
        spawnedExitUnconfirmed.push(process.identity);
        continue;
      }
      exited.push(process.identity);
    }
    this.notifyEligibilityChange();
    return this.ingressBootCleanupResult(
      spawnedExitUnconfirmed.length === 0 ? (adoptedExitUnknown.length === 0 ? 'cleaned' : 'cleanup_debt') : 'retryable',
      spawnedExitUnconfirmed.length === 0 ? undefined : 'spawned_exit_unconfirmed',
      exited, spawnedExitUnconfirmed, adoptedExitUnknown,
    );
  }

  async cleanupAuthenticatedOrphans(registryStatus: AdmissionRegistryStatus): Promise<AuthenticatedOrphanCleanupResult> {
    const protectedIdentities = this.admissionIdentityKeys(registryStatus);
    const discovered = await discoverSupervisedWorkers({
      runtimeWorkersDirectory: this.options.runtimeWorkersDirectory,
      rootKey: this.options.rootKey,
      authority: this.options.authority,
      masterControlPort: this.options.masterControlPort,
      client: { ...(this.options.client ?? {}) },
      mode: 'orphan-inventory',
      clientFor: (identity, authority, clientOptions) => this.clientFor(identity, authority, clientOptions),
    });
    const cleaned: ConfigProcessIdentity[] = [];
    const exitUnknown: ConfigProcessIdentity[] = [];
    const issues = [...discovered.issues];
    for (const worker of discovered.workers) {
      const identity: ConfigProcessIdentity = {
        master_generation: worker.status.master_generation,
        worker_instance_id: worker.status.worker_instance_id,
        worker_slot: worker.status.worker_slot,
      };
      const workerKey = JSON.stringify([identityKey(identity), worker.status.boot_nonce]);
      if (protectedIdentities.has(workerKey)) continue;
      if (this.options.confirmOrphan !== undefined) {
        try {
          const refreshed = await this.options.confirmOrphan();
          if (this.admissionIdentityKeys(refreshed).has(workerKey)) continue;
        } catch (error) {
          issues.push({ file: worker.file, kind: 'unreachable', detail: error instanceof Error ? error.message : String(error) });
          continue;
        }
      }
      let process = [...this.owned.keys()].find((candidate): candidate is SupervisedConfigWorkerProcessAdapter =>
        candidate instanceof SupervisedConfigWorkerProcessAdapter
        && identityKey(candidate.identity) === identityKey(identity) && candidate.bootNonce === worker.status.boot_nonce);
      if (process === undefined) {
        process = new SupervisedConfigWorkerProcessAdapter({
          identity,
          descriptorPath: worker.file,
          supervisionSeed: deriveWorkerSupervisionSeed(this.options.rootKey, identity.master_generation, identity.worker_instance_id, identity.worker_slot),
          client: { ...(this.options.client ?? {}), authority: this.options.authority },
          pid: worker.status.pid,
          readyClient: worker.client,
          clientFor: (clientOptions) => this.clientFor(identity, clientOptions.authority, clientOptions),
          processIdentity: this.options.processIdentity,
          kernelBootId: this.kernelBootId,
        });
        process.bootNonce = worker.status.boot_nonce;
        try {
          // Orphan handling also requires exact OS ownership before registration.
          await process.initialization;
        } catch (error) {
          process.disconnect();
          issues.push({ file: worker.file, kind: 'unreachable', detail: error instanceof Error ? error.message : String(error) });
          continue;
        }
        this.identities.add(identityKey(identity));
        if (!this.adapters.has(identityKey(identity))) this.adapters.set(identityKey(identity), process);
        this.owned.set(process, { process });
        this.bindUnavailable(process);
        this.bindExit(process);
      }
      try {
        if (process.origin === 'spawned') {
          await process.terminate('graceful').catch(() => undefined);
          let exit = await this.waitForExactExit(process);
          if (exit === null) {
            await process.terminate('force').catch(() => undefined);
            exit = await this.waitForExactExit(process);
          }
          if (exit === null) {
            exitUnknown.push(identity);
            issues.push({ file: worker.file, kind: 'unreachable', detail: 'worker exit was not confirmed' });
            continue;
          }
          cleaned.push(identity);
        } else {
          try {
            await process.terminate('graceful');
          } catch (error) {
            // Graceful shutdown may itself fail; the exact OS probe still decides the
            // outcome. The issue is kept for observability while exitUnknown keeps
            // driving admission recovery, so ownership is never dropped on a transport error.
            issues.push({ file: worker.file, kind: 'unreachable', detail: error instanceof Error ? error.message : String(error) });
          }
          if (await this.waitForExactExit(process) !== null) {
            // The guard is permanently retired. Release the probe lock so launch
            // debt settlement can reacquire it and verify the signed cleanup.
            process.releaseLifetimeRetirementFence();
            cleaned.push(identity);
          } else {
            // No exit proof: ownership is kept (no release, no disconnect) and the caller
            // retries through the exitUnknown channel.
            exitUnknown.push(identity);
          }
        }
      } catch (error) {
        issues.push({ file: worker.file, kind: 'unreachable', detail: error instanceof Error ? error.message : String(error) });
      }
    }
    // Retired terminal descriptors are retained until ingress release succeeds. Once the
    // current signed registry no longer protects them, reclaim only MAC-valid completed
    // cleanup records whose exact process identity is dead/mismatched.
    try {
      const kernelBootId = await this.kernelBootId();
      const directory = resolve(this.options.runtimeWorkersDirectory);
      const entries = await readdir(directory, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
        const path = resolve(directory, entry.name);
        let descriptor: ReturnType<typeof parseWorkerDescriptor>;
        try {
          const raw = JSON.parse(await readFile(path, 'utf8')) as unknown;
          const hint = parseWorkerDescriptorHint(raw);
          if (entry.name !== `${hint.worker_instance_id}.json`) continue;
          const seed = deriveWorkerSupervisionSeed(this.options.rootKey, hint.master_generation, hint.worker_instance_id, hint.worker_slot);
          descriptor = parseWorkerDescriptor(raw, deriveWorkerSupervisionCredential(seed, hint.boot_nonce));
        } catch { continue; }
        const identity: ConfigProcessIdentity = { master_generation: descriptor.master_generation,
          worker_instance_id: descriptor.worker_instance_id, worker_slot: descriptor.worker_slot };
        const key = JSON.stringify([identityKey(identity), descriptor.boot_nonce]);
        if (protectedIdentities.has(key)) continue;
        if (await this.options.retirementRepository?.getRetirementDescriptorCleanupState(identity.worker_instance_id) === 'pending') continue;
        const terminal = descriptor.evidence.message;
        if ((terminal?.status !== 'worker-drained' && terminal?.status !== 'worker-drain-failed')
          || descriptor.evidence.kind !== (terminal.status === 'worker-drained' ? 'drained' : 'drain-failed')
          || terminal.pid !== descriptor.pid || terminal.master_generation !== descriptor.master_generation
          || terminal.worker_instance_id !== descriptor.worker_instance_id || terminal.worker_slot !== descriptor.worker_slot
          || terminal.boot_nonce !== descriptor.boot_nonce || terminal.revision !== descriptor.revision
          || terminal.content_hash !== descriptor.content_hash || terminal.plugin_catalog_hash !== descriptor.plugin_catalog_hash
          || terminal.boot_id !== kernelBootId || terminal.exit_remaining_ms <= 0
          || terminal.cleanup_state === 'pending') continue;
        const known = [...this.exitHistory].some(([process, evidence]) =>
          identityKey(process.identity) === identityKey(identity) && process.pid === descriptor.pid
          && evidence.pid === descriptor.pid && evidence.terminalDrain?.drain_id === terminal.drain_id
          && evidence.terminalDrain.exit_deadline_ns === terminal.exit_deadline_ns);
        let cleanupFence: import('../supervision/process-lifetime-guard').ProcessLifetimeRetirementFence | undefined;
        if (!known && this.options.processIdentity === undefined && process.platform !== 'win32') {
          if (descriptor.lifetime_guard === undefined) continue;
          const { held: _held, ...facts } = descriptor.lifetime_guard;
          const proof = probeExistingProcessLifetimeGuard(facts);
          if (proof.kind !== 'confirmed') continue;
          cleanupFence = proof.fence;
        } else {
          const probe = known ? 'dead' : await (this.options.processIdentity?.probeInstance ?? probeProcessInstance)(descriptor.pid, descriptor.worker_instance_id);
          if (probe !== 'dead' && probe !== 'mismatch') continue;
        }
        try {
        const latestRaw = JSON.parse(await readFile(path, 'utf8')) as unknown;
        const latestHint = parseWorkerDescriptorHint(latestRaw);
        if (latestHint.master_generation !== identity.master_generation
          || latestHint.worker_instance_id !== identity.worker_instance_id || latestHint.worker_slot !== identity.worker_slot
          || latestHint.boot_nonce !== descriptor.boot_nonce) continue;
        const latestSeed = deriveWorkerSupervisionSeed(this.options.rootKey, latestHint.master_generation,
          latestHint.worker_instance_id, latestHint.worker_slot);
        const latest = parseWorkerDescriptor(latestRaw, deriveWorkerSupervisionCredential(latestSeed, latestHint.boot_nonce));
        if (latest.pid !== descriptor.pid || latest.evidence.kind !== descriptor.evidence.kind
          || !canonicalJsonEquals(latest.lifetime_guard, descriptor.lifetime_guard)
          || !canonicalJsonEquals(latest.evidence.message, terminal)) continue;
        const launch = await this.options.launchRepository?.getWorkerLaunch(identity.worker_instance_id);
        if (launch != null) {
          if (!this.descriptorMatchesWorkerLaunch(launch, latest, terminal.publication)
            || (latest.cleanup !== undefined && !this.descriptorMatchesWorkerLaunch(launch, latest, latest.cleanup.publication))) {
            issues.push({ file: path, kind: 'unreachable', detail: 'completed worker descriptor does not match original launch' });
            continue;
          }
        }
        this.endRequestLogOwner(descriptor.worker_instance_id, descriptor.boot_nonce);
        if (launch != null) {
          await this.recordLaunchExit(identity.worker_instance_id, {
            exited: true, pid: descriptor.pid, terminalDrain: terminal, cleanup_state: latest.cleanup?.cleanup_state,
          });
          // Keep negative or conflicting signed proof available to the next master.
          if (terminal.cleanup_state !== 'success'
            || (latest.cleanup !== undefined && latest.cleanup.cleanup_state !== 'success')) continue;
        }
        await removeWorkerDescriptor(path);
        try {
          await readFile(path);
          exitUnknown.push(identity);
          issues.push({ file: path, kind: 'unreachable', detail: 'completed worker descriptor could not be removed' });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') cleaned.push(identity);
          else {
            exitUnknown.push(identity);
            issues.push({ file: path, kind: 'unreachable', detail: 'completed worker descriptor removal could not be verified' });
          }
        }
        } finally { cleanupFence?.close(); }
      }
    } catch (error) {
      issues.push({ file: this.options.runtimeWorkersDirectory, kind: 'unreachable',
        detail: error instanceof Error ? error.message : String(error) });
    }
    return { cleaned, exitUnknown, issues };
  }

  private admissionIdentityKeys(status: AdmissionRegistryStatus): Set<string> {
    const sets = [status.active, status.prepared, ...status.retired];
    return new Set(sets.flatMap((set) => set === null ? [] : parseAdmissionSet(set).workers.map((worker) =>
      JSON.stringify([identityKey(worker), worker.boot_nonce]))));
  }

  private admissionRegistrySnapshot(status: AdmissionRegistryStatus): { readonly protectedWorkers: Set<string>; readonly registryIdentity: string } {
    if (typeof status !== 'object' || status === null || !Array.isArray(status.retired)) throw new Error('admission registry is unavailable');
    const sets = [status.active, status.prepared, ...status.retired].map((set) => set === null ? null : parseAdmissionSet(set));
    const protectedWorkers = new Set(sets.flatMap((set) => set === null ? [] : set.workers.map((worker) => this.admissionWorkerKey({
      master_generation: worker.master_generation, worker_instance_id: worker.worker_instance_id, worker_slot: worker.worker_slot,
    }, worker.boot_nonce, worker.private_port, set.revision, set.content_hash, set.plugin_catalog_hash))));
    return {
      protectedWorkers,
      registryIdentity: JSON.stringify(sets.map((set) => set === null ? null : admissionSetIdentity(set))),
    };
  }

  private async confirmUnchangedRegistry(
    getFreshRegistry: () => Promise<AdmissionRegistryStatus>,
    expectedRegistryIdentity: string,
  ): Promise<'registry_unavailable' | 'registry_changed' | null> {
    try {
      return this.admissionRegistrySnapshot(await getFreshRegistry()).registryIdentity === expectedRegistryIdentity ? null : 'registry_changed';
    } catch {
      return 'registry_unavailable';
    }
  }

  private ownedAdmissionWorkerKey(process: SupervisedConfigWorkerProcessAdapter): string | null {
    const status = process.cachedStatus;
    const credential = process.supervisionCredential;
    if (status === null || credential === null || process.bootNonce === null
      || credential.identity.process_instance_id !== process.identity.worker_instance_id
      || credential.identity.boot_nonce !== process.bootNonce
      || status.master_generation !== process.identity.master_generation
      || status.worker_instance_id !== process.identity.worker_instance_id
      || status.worker_slot !== process.identity.worker_slot || status.boot_nonce !== process.bootNonce
      || status.private_port === null || status.revision === null || status.content_hash === null || status.plugin_catalog_hash === null) return null;
    return this.admissionWorkerKey(process.identity, process.bootNonce, status.private_port,
      status.revision, status.content_hash, status.plugin_catalog_hash);
  }

  private ingressBootCleanupResult(
    kind: IngressBootWorkerCleanupResult['kind'],
    code: Extract<IngressBootWorkerCleanupResult, { readonly kind: 'retryable' }>['code'] | undefined,
    exited: readonly ConfigProcessIdentity[],
    spawnedExitUnconfirmed: readonly ConfigProcessIdentity[],
    adoptedExitUnknown: readonly ConfigProcessIdentity[],
  ): IngressBootWorkerCleanupResult {
    const exitUnknown = [...spawnedExitUnconfirmed, ...adoptedExitUnknown];
    if (kind === 'retryable') return { kind, code: code!, exited, spawnedExitUnconfirmed, adoptedExitUnknown, exitUnknown };
    return { kind, exited, spawnedExitUnconfirmed, adoptedExitUnknown, exitUnknown };
  }

  private admissionWorkerKey(
    identity: ConfigProcessIdentity,
    bootNonce: string,
    privatePort: number | null,
    revision: number | null,
    contentHash: string | null,
    pluginCatalogHash: string | null,
  ): string {
    return JSON.stringify([identityKey(identity), bootNonce, privatePort, revision, contentHash, pluginCatalogHash]);
  }

  private exitEvidenceIsUsable(
    process: SupervisedConfigWorkerProcessAdapter,
    evidence: WorkerExitEvidence,
  ): boolean {
    if (evidence.pid !== process.pid) return false;
    // Physical exit is independent of terminal cleanup publication. Child exit or
    // lifetime guard proof already belongs to this exact process object.
    return true;
  }

  private async waitForExactExit(process: SupervisedConfigWorkerProcessAdapter): Promise<WorkerExitEvidence | null> {
    const known = this.exitHistory.get(process);
    if (known !== undefined && this.exitEvidenceIsUsable(process, known)) return known;
    let evidence: WorkerExitEvidence | null = null;
    let resolveExit!: () => void;
    const exited = new Promise<void>((resolve) => { resolveExit = resolve; });
    const unsubscribe = process.subscribeExit((value) => {
      if (!this.exitEvidenceIsUsable(process, value)) return;
      evidence = value;
      resolveExit();
    });
    if (process.origin === 'adopted') {
      // Adopted workers have no child exit event: poll the exact guard/signed
      // descriptor proof inside the existing shutdown deadline instead of doing one
      // immediate probe after the graceful ACK.
      const deadline = Date.now() + this.options.shutdownTimeoutMs;
      try {
        while (evidence === null) {
          const remaining = deadline - Date.now();
          if (remaining <= 0) break;
          if (typeof process.verifyExactExit === 'function') {
            try {
              const verified = await process.verifyExactExit();
              if (verified !== null && this.exitEvidenceIsUsable(process, verified)) evidence = verified;
            } catch { /* unknown exit stays unproven */ }
          }
          if (evidence !== null) break;
          const left = deadline - Date.now();
          if (left <= 0) break;
          await raceWithTimeout(exited, Math.min(left, 5));
        }
      } finally { unsubscribe(); }
      return evidence;
    }
    try { await raceWithTimeout(exited, this.options.shutdownTimeoutMs); }
    finally { unsubscribe(); }
    if (evidence !== null) return evidence;
    // Spawned fallback: an exact OS probe after its existing bounded wait. An unknown
    // probe keeps ownership with the caller.
    if (typeof process.verifyExactExit === 'function') {
      try {
        const verified = await process.verifyExactExit();
        return verified !== null && this.exitEvidenceIsUsable(process, verified) ? verified : null;
      } catch { return null; }
    }
    return null;
  }

  subscribeUnavailable(listener: (process: SupervisedConfigWorkerProcessAdapter, evidence: WorkerUnavailableEvidence) => void): () => void {
    this.unavailableListeners.add(listener);
    return () => { this.unavailableListeners.delete(listener); };
  }

  subscribeEligibilityChange(listener: () => void): () => void {
    this.eligibilityListeners.add(listener);
    return () => { this.eligibilityListeners.delete(listener); };
  }

  onUnavailable(listener: (process: SupervisedConfigWorkerProcessAdapter, evidence: WorkerUnavailableEvidence) => void): () => void {
    return this.subscribeUnavailable(listener);
  }

  disconnect(): void {
    for (const { process } of this.owned.values()) process.disconnect();
    for (const entry of this.clients.values()) entry.client.disconnect();
    this.clients.clear();
    this.adapters.clear();
    this.notifyEligibilityChange();
  }

  private clientFor(identity: ConfigProcessIdentity, authority: WorkerControllerClientOptions['authority'], options: WorkerControllerClientOptions): WorkerControllerClient {
    const key = `${identityKey(identity)}:${options.credential.identity.boot_nonce}:${authority.controller_epoch}:${authority.controller_id}`;
    options = { ...options, authority };
    const port = Number(new URL(options.baseUrl).port);
    const existing = this.clients.get(key);
    if (existing !== undefined) {
      if (existing.bootNonce !== options.credential.identity.boot_nonce || existing.port !== port) {
        throw new Error('supervised worker identity already has a different control client');
      }
      return existing.client;
    }
    const client = new WorkerControllerClient(options);
    this.clients.set(key, { client, bootNonce: options.credential.identity.boot_nonce, port });
    client.subscribeControlState((state) => {
      this.notifyEligibilityChange();
      if (state === 'disconnected' && this.clients.get(key)?.client === client) this.clients.delete(key);
    });
    return client;
  }

  private bindUnavailable(process: SupervisedConfigWorkerProcessAdapter): void {
    process.subscribeUnavailable((evidence) => {
      this.notifyEligibilityChange();
      for (const listener of [...this.unavailableListeners]) listener(process, evidence);
    });
  }

  private notifyEligibilityChange(): void {
    for (const listener of [...this.eligibilityListeners]) {
      try { listener(); } catch { /* eligibility observers must not affect worker supervision */ }
    }
  }

  private bindExit(process: SupervisedConfigWorkerProcessAdapter): void {
    process.subscribeExit((evidence) => {
      void this.recordLaunchExit(process.identity.worker_instance_id, evidence).catch(() => undefined);
      const known = this.exitHistory.get(process);
      if (known !== undefined && this.exitEvidenceIsUsable(process, known)) return;
      this.exitHistory.set(process, evidence);
      this.retiredInstanceIds.add(process.identity.worker_instance_id);
      if (!this.owned.has(process)) return;
      if (!this.exitEvidenceIsUsable(process, evidence)) return;
      this.owned.delete(process);
      this.committed.delete(process);
      if (![...this.owned.keys()].some((candidate) => identityKey(candidate.identity) === identityKey(process.identity))) {
        this.identities.delete(identityKey(process.identity));
      }
      if (this.adapters.get(identityKey(process.identity)) === process) this.adapters.delete(identityKey(process.identity));
      this.notifyEligibilityChange();
      for (const listener of [...this.exitListeners]) listener(process, evidence);
    });
  }

  /**
   * Best-effort durable exit fact for a registered launch. Physical exit is not cleanup
   * proof: only a signed worker cleanup report may upgrade the ledger to `released`.
   */
  private recordLaunchExit(workerInstanceId: string, evidence: WorkerExitEvidence): Promise<void> {
    const repository = this.options.launchRepository;
    if (repository === undefined) return Promise.resolve();
    const states = [evidence.cleanup_state, evidence.terminalDrain?.cleanup_state].filter((state) => state !== undefined);
    const cleanup = states.length > 0 && states.every((state) => state === 'success')
      ? 'released' as const : 'unknown' as const;
    const previous = this.launchExitStates.get(workerInstanceId);
    if (previous !== undefined && (previous.state === 'released' || previous.state === cleanup)) {
      return previous.written;
    }
    const write = (previous?.written ?? Promise.resolve())
      .catch(() => undefined)
      .then(() => repository.recordWorkerLaunchExit(workerInstanceId, { kind: 'exited', cleanup }, Date.now()))
      .then(() => undefined)
      .catch((error: unknown) => {
        // The first failure belongs to the instance, not to whichever entry is current
        // when it rejects; a queued upgrade must not lose it or turn it into success.
        if (!this.launchExitFailures.has(workerInstanceId)) {
          this.launchExitFailures.set(workerInstanceId, { error });
        }
        throw error;
      });
    this.launchExitStates.set(workerInstanceId, { state: cleanup, written: write });
    // The event listener must not leak an unhandled rejection; shutdownAll awaits the
    // same promise and reports the actual durable-write failure.
    void write.catch(() => undefined);
    return write;
  }

  async shutdownOwned(): Promise<readonly WorkerExitEvidence[]> {
    const processes = [...this.owned.values()];
    const exits: WorkerExitEvidence[] = [];
    await Promise.all(processes.map(async ({ process }) => {
      const known = this.exitHistory.get(process) ?? null;
      let exit: WorkerExitEvidence | null = known !== null && this.exitEvidenceIsUsable(process, known) ? known : null;
      let resolveExit: (() => void) | null = null;
      const exitPromise = new Promise<void>((resolve) => { resolveExit = resolve; });
      const unsubscribe = process.subscribeExit((evidence) => {
        if (!this.exitEvidenceIsUsable(process, evidence)) return;
        exit = evidence;
        resolveExit?.();
      });
      try {
        try { await process.terminate('graceful'); } catch { /* force below */ }
        if (process.origin === 'adopted' && exit === null) {
          // Graceful /shutdown ACK is not exit proof. Wait for the exact guard/signed
          // descriptor proof within the existing bounded shutdown deadline.
          exit = await this.waitForExactExit(process);
        }
        if (process.origin === 'spawned' && exit === null) {
          await raceWithTimeout(exitPromise, this.options.shutdownTimeoutMs);
        }
        if (process.origin === 'spawned' && exit === null) {
          // Force fails closed by design; the fallback call is kept so ownership is
          // simply retained when no proof arrives.
          try { await process.terminate('force'); } catch { /* retain unknown exit */ }
          await raceWithTimeout(exitPromise, this.options.shutdownTimeoutMs);
        }
        if (exit === null && process.origin !== 'adopted' && typeof process.verifyExactExit === 'function') {
          // Spawned fallback only; an adopted worker already had its bounded exact wait.
          try {
            const verified = await process.verifyExactExit();
            if (verified !== null && this.exitEvidenceIsUsable(process, verified)) exit = verified;
          } catch { /* unknown exit stays unproven */ }
        }
        if (exit === null) return; // no proof: ownership and the control connection stay
        exits.push(exit);
        process.disconnect();
        this.owned.delete(process);
        this.committed.delete(process);
        this.identities.delete(identityKey(process.identity));
        this.adapters.delete(identityKey(process.identity));
      } finally {
        unsubscribe();
      }
    }));
    this.notifyEligibilityChange();
    return exits;
  }
}
