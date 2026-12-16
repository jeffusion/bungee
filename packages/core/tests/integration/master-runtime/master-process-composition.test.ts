import { describe, expect, spyOn, test } from 'bun:test';
import { join, resolve } from 'node:path';
import { Database } from 'bun:sqlite';
import { lstat, mkdtemp, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import type { Sha256Digest } from '@jeffusion/bungee-types';
import { startMasterComposition, type MasterProcessDependencies, type MasterProcessCoordinator } from '../../../src/master-runtime/composition';
import { handleManagementRequest, trackManagementResponse, type ManagementListenerOptions } from '../../../src/management-listener';
import { MasterRuntime } from '../../../src/master-runtime/runtime';
import { MasterStatsInitializationError } from '../../../src/master-runtime/master-stats';
import { MasterConfigPublicationCoordinator, type ConfigPublicationWorkerProcess, type PreparedWorkerAdmission, type ServingConfigWorker } from '../../../src/config-publication';
import type { DaemonBootstrap } from '../../../src/daemon-control/bootstrap';
import type { DaemonMetadataV1 } from '@jeffusion/bungee-types';
import { DAEMON_AUTHORIZATION_HEADER, DAEMON_BOOT_HEADER, DAEMON_INSTANCE_HEADER, DAEMON_PID_HEADER, DAEMON_SHUTDOWN_PATH } from '../../../src/daemon-control';
import { installMasterSignalHandlers } from '../../../src/master-runtime/signal-handlers';
import { ComponentRecovery } from '../../../src/master-runtime/component-recovery';
import { acquireMasterInstanceLock, type MasterInstanceLock } from '../../../src/master-runtime/instance-lock';
import { WorkerAdmissionRegistry } from '../../../src/public-listener/admission-registry';
import { runtimePluginState } from '../../helpers/runtime-plugin-state';
import type { ActiveConfigurationPublication, ControlProjection, RepositorySnapshot } from '../../../src/config-storage';
import { ConfigRepository, ConfigRepositoryError } from '../../../src/config-storage';
import { ConfigurationStorageResultUnknownError } from '../../../src/config-storage/storage-protocol';
import type { ColdStartResult } from '../../../src/config-storage/runtime-cutover';
import { PluginDependencyGraph } from '../../../src/plugin-dependencies';
import { armProcessLifetimeGuard, writeProcessLifetimeHeldAck } from '../../../src/supervision/process-lifetime-guard';
import { deriveSupervisionProcessKey } from '../../../src/supervision/protocol';
import { throwIfPublicationCancelled } from '../../../src/config-publication/publication-runner';
import * as processIdentity from '../../../src/master-runtime/process-identity';
import type { AdmissionSet } from '../../../src/ingress';
import { createAsyncMasterStats, migrateAccessDatabaseAsync } from '../../../src/master-runtime/observability-client';

const HASH: Sha256Digest = `sha256:${'a'.repeat(64)}`;
const ANONYMOUS_MANAGEMENT_PROTECTION = Object.freeze({required:false,selectedProvider:null,generation:0});
const OPTIONS = Object.freeze({
  configDbPath: '/work/data/bungee.db',
  configDbLockPath: '/work/data/bungee.db.lock',
  workerCount: 2,
  host: '127.0.0.1',
  port: 8088,
  managementHost: '127.0.0.1',
  managementPort: 8089,
  masterControlPort: 3011,
  ingressControlPort: 3010,
  ingressInstanceLockPath: '/work/data/ingress.instance.lock',
  startupApplyTimeoutMs: 101,
  drainTimeoutMs: 102,
  shutdownTimeoutMs: 105,
});

type Stage =
  | 'config-lock' | 'access-lock' | 'plugin-lock' | 'migration' | 'claim' | 'resolver' | 'catalog' | 'repository'
  | 'admission' | 'secret' | 'ingress' | 'launch' | 'factory' | 'coordinator'
  | 'generation' | 'listener' | 'runtime' | 'runtime-start' | 'signals';

function fixture(
  failAt?: Stage,
  workerExitConfirmed = true,
  withIngress = false,
  authenticatedIngressSession = true,
  runtimeShutdownError?: Error,
  realRuntime = false,
  ingressStartupCleanup = true,
) {
  const events: string[] = [];
  let factoryOptions: object | null = null;
  let managementOptions: any = null;
  let controlOptions: any = null;
  let ingressMutationReadiness: { readonly ready: true } | { readonly ready: false; readonly reason: string } = { ready: true };
  let failReadinessSnapshot = false;
  let workerDisconnects = 0;
  let publishedVersion = 0;
  const cleanupProcess = {
    slot: 0,
    identity: {
      master_generation: '30000000-0000-4000-8000-000000000001',
      worker_instance_id: '40000000-0000-4000-8000-000000000001',
      worker_slot: 0,
    },
    pid: 10_000,
    terminate: async () => { events.push('workers.terminate'); },
  } as unknown as ConfigPublicationWorkerProcess;
  const fail = (stage: Stage): void => {
    events.push(stage);
    if (failAt === stage) throw new Error(`failed:${stage}`);
  };
  const unused = (): never => { throw new Error('unused fake method'); };
  const repository = {
    getManagementProtection: () => ANONYMOUS_MANAGEMENT_PROTECTION,
    refreshControlProjection: async (): Promise<ControlProjection> => ({snapshot:repository.getSnapshot(),managementProtection:ANONYMOUS_MANAGEMENT_PROTECTION}),
    getSnapshot: realRuntime ? () => {
      if (failReadinessSnapshot) { failReadinessSnapshot = false; throw new Error('readiness snapshot failed'); }
      return recoverySnapshot();
    } : recoverySnapshot,
    getServingSnapshot: async () => null,
    appendServingSnapshot: async () => undefined,
    getActivePublication: async () => null,
    claimPublicationTarget: async () => null,
    requestPublicationCancellation: async () => { throw new Error('no publication owner'); },
    enterPublicationPrepare: async () => ({ kind: 'granted' as const, operation: { mutation_id: 'mutation-1' } as never }),
    confirmPublicationCandidateExited: unused,
    recordPublicationCandidateExit: unused,
    getOutstandingPublicationCandidates: async () => [],
    registerWorkerLaunch: unused,
    fenceWorkerLaunchNotStarted: unused,
    recordWorkerLaunchAdmitted: unused,
    recordWorkerLaunchExit: unused,
    recordWorkerLaunchCapacityReclaimed: unused,
    getWorkerLaunch: async () => null,
    getWorkerLaunchAllocationFacts: async () => null,
    getWorkerLaunchInventory: async () => [],
    getPublicationRecoveryBarrier: async () => null,
    getUnsettledWorkerLaunches: async () => [],
    getOperationState: unused,
    getCurrentOperationState: async () => null,
    getCurrentRecovery: async () => null,
    getRecovery: async () => null,
    getSupervisionState: unused,
    createManualRecovery: unused,
    claimRecoveryAttempt: unused,
    scheduleRecoveryRetry: unused,
    succeedRecovery: unused,
    stopRecovery: unused,
    requeueRecovery: unused,
    commit: unused,
    beginPublication: unused,
    beginWorkerAttempt: unused,
    beginDrainingRecovery: unused,
    recordWorkerResult: unused,
    markDraining: unused,
    finalizePublication: unused,
    freezePublicationRetirementDrainStart: unused,
    getPublicationServingSet: unused,
    freezePublicationServingSet: unused,
    confirmPublicationServingMemberExit: unused,
    getPublicationRetirement: unused,
    freezePublicationRetirement: unused,
    recordPublicationRetirementEvidence: unused,
    stopPublicationRetirement: unused,
    retryPublicationRetirement: unused,
    markPublicationRetirementReleased: unused,
    getRetiredWorkerInstanceIds: unused,
    getRetirementDescriptorCleanupState: unused,
    getRuntimeRecoveryBudget: unused,
    getRuntimeRecoveryStartupGate: unused,
    getPublicationRetirementRetry: unused,
    requestPublicationRetirementRetry: unused,
    consumeRuntimeRecoveryRestartTicket: unused,
    observeRuntimeRecoveryHealth: unused,
    close: async () => { events.push('repository.close'); },
    claimControllerWithCapability: async (_capability: unknown, controllerId: string) => {
      fail('claim');
      return { instance_id: '11111111-1111-4111-8111-111111111111', controller_epoch: 1,
        current_controller_id: controllerId, updated_at: 123 };
    },
  };
  const admission = {
    prepare: unused,
    adoptCommitted: unused,
    snapshot: () => [],
    acquire: () => ({ worker: null, release: () => undefined }),
    clear: () => { events.push('admission.clear'); },
  };
  const workerFactory = {
    spawn: unused,
    pids: () => workerExitConfirmed ? [] : [99],
    owns: () => false,
    snapshot: () => realRuntime ? [cleanupProcess] : [],
    subscribeExit: () => () => undefined,
    subscribeUnavailable: () => () => undefined,
    disconnectAll: () => { workerDisconnects += 1; },
    markCommitted: () => undefined,
    setRateLimitSession: () => undefined,
    retireForIngressBootChange: async () => ({
      kind: 'cleaned' as const, exited: [], spawnedExitUnconfirmed: [], adoptedExitUnknown: [], exitUnknown: [],
    }),
    disconnectProcesses: () => undefined,
    discardConfirmedUncommitted: async () => undefined,
    shutdownAll: async () => { events.push('factory.shutdown'); return []; },
    discoverAndAdopt: unused,
  };
  const listener = {
    port: 8088,
    hostname: '127.0.0.1',
    start: () => { events.push('management.bind'); },
    ready: () => { events.push('management.ready'); },
    stop: async () => { events.push('management.close'); },
  };
  let runtime: {
    start(): Promise<void>;
    shutdown(): Promise<void>;
    shutdownAfterStartupFailure?(): Promise<void>;
    reportAsynchronousFailure(error: Error): void;
  } = {
    start: async () => {
      fail('runtime-start');
      events.push('worker/admission');
      listener.ready();
    },
    shutdown: async () => {
      events.push('runtime.shutdown');
      events.push('master-control.close');
      if (runtimeShutdownError !== undefined) throw runtimeShutdownError;
    },
    reportAsynchronousFailure: () => { events.push('runtime.async-failure'); },
  };
  const compileOptions = Object.freeze({
    pluginSchemas: new Map(),
    availablePlugins: new Set<string>(),
    pluginCatalogHash: HASH,
  });
  const dependencies = {
    context: {
      cwd: '/work',
      moduleDirectory: '/work/packages/core/src',
      executable: '/bun',
      entry: '/work/packages/core/src/main.ts',
      pid: 42,
      accessLogDbPath: '/work/logs/access.db',
    },
    clock: { now: () => 123 },
    readOptions: () => {
      events.push('options');
      return OPTIONS;
    },
    acquireInstanceLock: async (path) => {
      const stage = path === OPTIONS.configDbLockPath ? 'config-lock' : path.endsWith('plugin-state.db.lock') ? 'plugin-lock' : 'access-lock';
      fail(stage);
      return { release: async () => { events.push(`${stage}.release`); } };
    },
    migrateAccessDatabase: async () => { fail('migration'); },
    createPluginPathResolver: () => { fail('resolver'); return {}; },
    buildPluginCatalog: async () => {
      fail('catalog');
      return { hash: HASH, toCompileOptions: () => compileOptions };
    },
    resolveAuthToken: (token: string) => `resolved:${token}`,
    openRepository: async (_path, options) => {
      fail('repository');
      expect(options).not.toHaveProperty('workerCount');
      if (options.compileOptions !== undefined) expect(options.compileOptions).toBe(compileOptions);
      return repository;
    },
    openPluginState: async () => runtimePluginState(() => events.push('plugin-state.close')),
    createAdmission: () => { fail('admission'); return admission; },
    deriveTransportSecret: () => { fail('secret'); return Buffer.alloc(32, 7).toString('base64url'); },
    createControllerClaim: () => ({ consume<Result>(claim: () => Result): Result { return claim(); } }),
    resolveWorkerLaunch: (input) => {
      fail('launch');
      expect(input).toEqual({ executable: '/bun', entry: '/work/packages/core/src/main.ts' });
      return { source: 'source' as const, executable: '/bun', args: [input.entry] };
    },
    createWorkerFactory: (options) => {
      fail('factory');
      factoryOptions = options;
      expect(options.transportSecret).toBe(withIngress ? Buffer.alloc(32, 7).toString('base64url') : Buffer.alloc(32).toString('base64url'));
      expect(options.accessLogDbPath).toBe('/work/logs/access.db');
      return workerFactory;
    },
    createMasterGeneration: () => { fail('generation'); return '10000000-0000-4000-8000-000000000001'; },
    createCoordinator: (options) => {
      fail('coordinator');
      expect(options).toMatchObject({
        repository, workerFactory, admission,
        workerCount: 2, startupApplyTimeoutMs: 101, drainTimeoutMs: 102,
        pluginCatalogHash: HASH, masterGeneration: '10000000-0000-4000-8000-000000000001',
      });
      return realRuntime ? {
        recoverAndPublish: async () => ({
          kind: 'degraded' as const,
          http_status: 202 as const,
          error_code: 'control_readiness_failed' as const,
          failures: [],
          operation: { state: 'degraded', error_code: 'control_readiness_failed' },
          serving: [],
          recovery_disposition: 'retryable' as const,
        } as never),
        startCurrent: unused,
        publish: unused,
      } : { recoverAndPublish: unused, startCurrent: unused, publish: unused };
    },
    createManagementListener: (options) => {
      if (failAt === 'listener') throw new Error('failed:listener');
      if (options.profile === 'master-control') {
        controlOptions = options;
        return { ...listener, port: 3011, start: () => { events.push('master-control.bind'); }, stop: async () => { events.push('master-control.close'); } };
      }
      managementOptions = options;
      expect(options).toMatchObject({
        hostname: '127.0.0.1', port: 8089,
      });
      expect(options.controlApi?.handle).toBeFunction();
      return listener;
    },
    ...(withIngress ? {
      createIngressController: () => {
        fail('ingress');
        return {
          controlPort: 3010,
          hasTrustedActiveAdmission: () => false,
          authenticatedRateLimitSession: () => authenticatedIngressSession ? ({ supervisionPort: 3010, expectedIngress: {
            process_instance_id: '70000000-0000-4000-8000-000000000001',
            boot_nonce: '70000000-0000-4000-8000-000000000002',
          } }) : null,
          connect: async () => { events.push('ingress-connect'); },
          stop: async () => { events.push('ingress.stop'); },
          ...(ingressStartupCleanup ? {
            cleanupAfterStartupFailure: async () => {
              events.push('ingress.cleanup:preserved');
              return {
                kind: 'preserved' as const,
                origin: 'spawned' as const,
                evidence: {
                  registry: {
                    active: {
                      master_generation: '30000000-0000-4000-8000-000000000001',
                      websocket_max_connections: 512, websocket_max_message_bytes: 16 * 1024 * 1024, admission_sequence: 1,
                      revision: 1,
                      content_hash: HASH,
                      plugin_catalog_hash: HASH,
                      workers: [{
                        master_generation: cleanupProcess.identity.master_generation,
                        worker_instance_id: cleanupProcess.identity.worker_instance_id,
                        boot_nonce: '50000000-0000-4000-8000-000000000001',
                        worker_slot: cleanupProcess.identity.worker_slot,
                        private_port: 31_000,
                      }],
                    },
                    prepared: null,
                    retired: [],
                  },
                  statusRefreshed: true,
                  pendingAdmission: false,
                  uncertainAdmission: false,
                  pendingRetiredRelease: false,
                  reason: 'active' as const,
                },
              };
            },
          } : {}),
          prepare: unused,
          status: unused,
          queryRuntimeState: async () => ({version: publishedVersion}),
          publishRuntimeState: async (state: {version: number}) => { publishedVersion = state.version; },
          trustedActiveAdmission: () => null,
          trustedAdmissionRegistryIfFresh: () => ({ active: null, prepared: null, retired: [] }),
          mutationReadiness: () => ingressMutationReadiness,
        } as unknown as import('../../../src/ingress/master-controller').MasterIngressController;
      },
    } : {}),
    createRuntime: (options) => {
      fail('runtime');
      if (!realRuntime) return runtime;
      const actual = new MasterRuntime(options);
      runtime = {
        start: () => actual.start(),
        shutdown: () => actual.shutdown(),
        shutdownAfterStartupFailure: () => actual.shutdownAfterStartupFailure(),
        reportAsynchronousFailure: (error) => { events.push('runtime.async-failure'); actual.reportAsynchronousFailure(error as never); },
      };
      return runtime;
    },
    installSignalHandlers: (signalRuntime) => {
      fail('signals');
      return { shutdown: signalRuntime.shutdown, remove: () => { events.push('signals.remove'); } };
    },
  } satisfies MasterProcessDependencies;
  return { dependencies, events, factoryOptions: () => factoryOptions, managementOptions: () => managementOptions, controlOptions: () => controlOptions,
    workerDisconnects: () => workerDisconnects,
    setIngressMutationReadiness: (value: typeof ingressMutationReadiness) => { ingressMutationReadiness = value; },
    failNextReadinessSnapshot: () => { failReadinessSnapshot = true; },
  };
}

describe('master process composition', () => {
  test.each(['configuration', 'plugin'] as const)('storage %s failure removes management readiness and retains locks without close proof', async (storage) => {
    const harness = fixture(undefined, true, false, true, undefined, true);
    let failure: (() => void) | undefined;
    const closeFailure = new Error('storage close unconfirmed');
    const dependencies: MasterProcessDependencies = {
      ...harness.dependencies,
      openRepository: async (path, options) => {
        const repository = await harness.dependencies.openRepository(path, options);
        if (storage === 'configuration') {
          failure = () => options.onWorkerFailure?.(closeFailure as never);
          repository.close = async () => { throw closeFailure; };
        }
        return repository;
      },
      openPluginState: async (_path, options) => {
        const client = runtimePluginState();
        if (storage === 'plugin') {
          failure = () => options.onWorkerFailure?.(closeFailure as never);
          client.close = async () => { throw closeFailure; };
        }
        return client;
      },
    };
    // The storage lifecycle fixture has no real processes to identify.
    const bootId = spyOn(processIdentity, 'readKernelBootId').mockResolvedValue('test:master-storage');
    const handle = await startMasterComposition(dependencies).finally(() => bootId.mockRestore());
    expect(harness.managementOptions()!.health().management).toBe(true);
    failure!();
    expect(harness.managementOptions()!.health()).toMatchObject({live:true,management:false,data:false,degraded:true});
    const shutdownFailure = await handle.shutdown().catch(error => error);
    expect(shutdownFailure).toBeInstanceOf(AggregateError);
    expect(harness.events.some(event => event.endsWith('.release'))).toBe(false);
    handle.removeSignalHandlers();
  });
  test('constructs the production admission registry without relying on a mock acquire interface', async () => {
    const { dependencies } = fixture();
    const admission = new WorkerAdmissionRegistry();
    const handle = await startMasterComposition({ ...dependencies, createAdmission: () => admission,
      createCoordinator: () => ({ recoverAndPublish: async () => null, startCurrent: async () => ({ kind: 'startup_ready', serving: [] }),
        publish: async () => ({ kind: 'converged', http_status: 200, operation: {} as never, serving: [] }) }),
    });
    expect(admission.acquire().worker).toBeNull();
    handle.removeSignalHandlers();
  });

  test('exit recovery ignores handoff countdown changes but still fences admission changes', async () => {
    const previousSecret = process.env.BUNGEE_PLUGIN_SECRETS_KEY;
    process.env.BUNGEE_PLUGIN_SECRETS_KEY = Buffer.alloc(32, 7).toString('base64');
    const { dependencies } = fixture(undefined, true, true);
    const serving = recoveryWorker({ identity: { master_generation: '10000000-0000-4000-8000-000000000001',
      worker_instance_id: '20000000-0000-4000-8000-000000000001', worker_slot: 0 } } as ConfigPublicationWorkerProcess);
    const active = { websocket_max_connections: 512, websocket_max_message_bytes: 16 * 1024 * 1024, admission_sequence: 2, master_generation: serving.process.identity.master_generation,
      revision: serving.revision, content_hash: serving.content_hash, plugin_catalog_hash: serving.plugin_catalog_hash,
      workers: [{ ...serving.process.identity, boot_nonce: serving.boot_nonce!, private_port: serving.private_port }] };
    let reads = 0, changeMembership = false;
    let confirm!: NonNullable<Parameters<MasterProcessDependencies['createCoordinator']>[0]['confirmPreviousWorkersExited']>;
    try {
      const handle = await startMasterComposition({ ...dependencies,
        createIngressController: (options) => {
          const ingress = Reflect.apply(dependencies.createIngressController!, dependencies, [options]);
          ingress.status = async () => ({ registry: { active: { ...active, revision: active.revision + (changeMembership && reads > 0 ? 1 : 0) },
            prepared: null, retired: [], handoff: { retired_id: HASH, pending: 0, complete: true, remaining_ms: 3000 - ++reads } } }) as any;
          return ingress;
        },
        createWorkerFactory: (options) => ({ ...dependencies.createWorkerFactory(options), confirmPreviousWorkersExited: async () => true }),
        createCoordinator: (options) => {
          confirm = options.confirmPreviousWorkersExited!;
          return { recoverAndPublish: async () => null, startCurrent: async () => ({ kind: 'startup_ready', serving: [] }),
            publish: async () => ({ kind: 'converged', http_status: 200, operation: {} as never, serving: [] }) };
        },
      });
      expect(await confirm([serving])).toBe(true);
      reads = 0; changeMembership = true;
      expect(await confirm([serving])).toBe(false);
      handle.removeSignalHandlers();
    } finally {
      if (previousSecret === undefined) delete process.env.BUNGEE_PLUGIN_SECRETS_KEY;
      else process.env.BUNGEE_PLUGIN_SECRETS_KEY = previousSecret;
    }
  });
  test('constructs the approved production graph in strict order', async () => {
    const { dependencies, events } = fixture();
    const processHandle = await startMasterComposition(dependencies);

    expect(events).toEqual([
      'options', 'config-lock', 'access-lock', 'migration', 'resolver', 'catalog', 'repository', 'plugin-lock',
       'admission', 'master-control.bind', 'management.bind', 'management.ready', 'launch', 'factory', 'generation', 'coordinator',
      'runtime', 'management.ready', 'runtime-start', 'worker/admission', 'management.ready', 'signals',
    ]);
    processHandle.removeSignalHandlers();
  });

  test('binds management before ingress connect or worker construction', async () => {
    const previousSecret = process.env.BUNGEE_PLUGIN_SECRETS_KEY;
    process.env.BUNGEE_PLUGIN_SECRETS_KEY = Buffer.alloc(32, 7).toString('base64');
    try {
      const { dependencies, events } = fixture(undefined, true, true);
      const handle = await startMasterComposition(dependencies);
      expect(events.indexOf('management.bind')).toBeLessThan(events.indexOf('ingress-connect'));
      expect(events.indexOf('management.bind')).toBeLessThan(events.indexOf('factory'));
      expect(events.indexOf('ingress-connect')).toBeLessThan(events.indexOf('worker/admission'));
      expect(events.indexOf('management.ready')).toBeLessThan(events.indexOf('worker/admission'));
      handle.removeSignalHandlers();
    } finally {
      if (previousSecret === undefined) delete process.env.BUNGEE_PLUGIN_SECRETS_KEY;
      else process.env.BUNGEE_PLUGIN_SECRETS_KEY = previousSecret;
    }
  });

  test.each(['recovered', 'publishing-recovered', 'ingress-held', 'proof-blocked', 'worker-count-mismatch', 'catalog-mismatch', 'unknown-result', 'missing-provider',
    'foreground-matching-lock', 'foreground-lock-mismatch'] as const)(
    'guards cold-start recovery and reports its outcome for %s', async (scenario) => {
      const root = await mkdtemp(join(tmpdir(), 'bungee-cold-start-'));
      const previousSecret = process.env.BUNGEE_PLUGIN_SECRETS_KEY;
      process.env.BUNGEE_PLUGIN_SECRETS_KEY = Buffer.alloc(32, 7).toString('base64');
      const { dependencies, events, factoryOptions, managementOptions } = fixture(undefined, true, true);
      const configDbPath = join(root, 'bungee.db');
      const configDbLockPath = `${configDbPath}.lock`;
      const pluginLockPath = join(root, 'plugin-state.db.lock');
      const ingressLockPath = join(root, 'ingress.instance.lock');
      const configuredIngressLockPath = scenario === 'foreground-lock-mismatch' ? join(root, 'other.ingress.instance.lock') : ingressLockPath;
      const accessLockPath = join(root, 'access.db.lock');
      const lockPaths = [configDbLockPath, accessLockPath, pluginLockPath, ingressLockPath];
      const locks: MasterInstanceLock[] = [];
      const runtimeRecovery = new ComponentRecovery('fixture-owner', 'fixture-boot', {
        nowNs: () => 1n, supervisor: false, timer: null,
        exit: () => { throw new Error('fixture requested an unexpected restart'); },
        sleep: async () => {},
      });
      const recovered = scenario === 'recovered' || scenario === 'publishing-recovered';
      const blockedWithSameCount = scenario === 'proof-blocked';
      const workerCount = scenario === 'worker-count-mismatch' ? 3 : OPTIONS.workerCount;
      const initial = recoverySnapshot() as RepositorySnapshot;
      let snapshot = blockedWithSameCount ? {
        ...initial, aggregate: { ...initial.aggregate, plugin_activations: [{ plugin_name: 'dependent' }] },
      } : initial;
      const pluginDependencies = new PluginDependencyGraph([
        { name: 'dependency', version: '1.0.0' },
        { name: 'dependent', version: '1.0.0', dependencies: { dependency: '^1.0.0' } },
      ]);
      const catalogHash = scenario === 'catalog-mismatch' ? `sha256:${'b'.repeat(64)}` as const : HASH;
      const draining: ActiveConfigurationPublication = {
        snapshot, plugin_catalog_hash: catalogHash, targets: [],
        operation: { mutation_id: 'startup-draining', request_hash: HASH, expected_revision: 6, committed_revision: 7,
          kind: 'config', target_worker_count: 2, drain_recovery_generation: 0, last_drain_recovery_previous_generation: null,
          plugin_catalog_hash: catalogHash, cancel_requested: false, prepare_started: true, created_at: 10, updated_at: 20,
          state: scenario === 'publishing-recovered' ? 'publishing' : 'draining', result_status: null, error_code: null, error_detail: null },
      };
      let epoch = 0;
      let ownerReleased = false;
      let runPublicationQueue: (() => Promise<void>) | undefined;
      const activePublication = () => epoch === 0 && !ownerReleased ? draining : null;
      let handle: Awaited<ReturnType<typeof startMasterComposition>> | undefined;
      try {
        if (scenario === 'ingress-held') locks.push(await acquireMasterInstanceLock(ingressLockPath));
        handle = await startMasterComposition({
          ...dependencies, runtimeRecovery, hasWholeInstanceSupervisor: () => !scenario.startsWith('foreground-'),
          readOptions: () => ({ ...OPTIONS, configDbPath, configDbLockPath, workerCount, ingressInstanceLockPath: configuredIngressLockPath }),
          buildPluginCatalog: async () => {
            const catalog = await dependencies.buildPluginCatalog();
            if (!blockedWithSameCount) return catalog;
            return { ...catalog, toCompileOptions: () => ({ ...catalog.toCompileOptions(), pluginDependencies,
              availablePlugins: new Set(['dependency', 'dependent']) }) };
          },
          acquireInstanceLock: async (path) => {
            expect([configDbLockPath, '/work/logs/access.db.lock', pluginLockPath, ingressLockPath]).toContain(path);
            const lock = await acquireMasterInstanceLock(path === '/work/logs/access.db.lock' ? accessLockPath : path);
            locks.push(lock);
            return lock;
          },
          createCoordinator: () => ({
            recoverAndPublish: async () => { events.push('recover-existing-owner'); return null; },
            startCurrent: async () => ({ kind: 'startup_ready', serving: [] }),
            publish: async () => { throw new Error('unexpected fixture publication'); },
          }),
          createRuntime: (options) => {
            const runtime = dependencies.createRuntime(options);
            runPublicationQueue = async () => {
              options.publicationTasks.wake();
              await options.publicationTasks.enqueueRecovery(async () => ({ kind: 'complete' }));
            };
            return { ...runtime, start: async () => {
              if (blockedWithSameCount || scenario === 'worker-count-mismatch') await options.coordinator.recoverAndPublish();
              await runtime.start();
            } };
          },
          openRepository: async (path, options) => {
            const repository = await dependencies.openRepository(path, blockedWithSameCount ? { ...options, compileOptions: undefined } : options);
            if (options.compileOptions !== undefined) events.push('catalog-open');
            return {
              ...repository,
              close: async () => {
                if (scenario === 'unknown-result') throw new Error('storage closure unconfirmed');
                await repository.close();
              },
              getSnapshot: () => snapshot,
              getActivePublication: async () => activePublication(),
              assertIngressLockForStartup: async (lockPath) => {
                events.push('ingress-lock-checked');
                expect(lockPath).toBe(configuredIngressLockPath);
                expect(options.compileOptions).toBeUndefined();
                if (lockPath !== ingressLockPath) throw new ConfigRepositoryError('invalid_operation', 'fixture ingress lock mismatch');
              },
              claimPublicationTarget: async () => blockedWithSameCount || scenario === 'worker-count-mismatch' ? activePublication() : null,
              commit: async (command) => {
                events.push('startup-configuration-write');
                snapshot = { ...snapshot, revision: snapshot.revision + 1, aggregate: command.aggregate };
                return { kind: 'committed', snapshot, operation: draining.operation };
              },
              applyPendingRequestLogsDefault: async () => {
                if (ownerReleased && snapshot.revision === initial.revision) {
                  snapshot = { ...snapshot, revision: snapshot.revision + 1, aggregate: { ...snapshot.aggregate,
                    plugin_activations: [...snapshot.aggregate.plugin_activations, { plugin_name: 'request-logs' }] } };
                }
              },
              getRuntimeRecoveryStartupGate: async () => {
                events.push('budget-checked');
                return { kind: 'ready', budget: { tickets: 0, last_ticket_id: null, retry_boot_id: null, retry_at_ns: null,
                  healthy_owner: null, healthy_boot_id: null, healthy_since_ns: null, healthy_last_ns: null } };
              },
              getManagementProtection: () => scenario === 'missing-provider'
                ? { required: true, selectedProvider: 'protected-provider', generation: 1 } : ANONYMOUS_MANAGEMENT_PROTECTION,
              getRuntimeEpoch: async () => epoch,
              async recoverInterruptedPublication(lockPath): Promise<ColdStartResult> {
                expect(lockPath).toBe(ingressLockPath);
                events.push('cold-start');
                expect(events).toContain('budget-checked');
                expect(events).not.toContain('ingress');
                expect(events).not.toContain('factory');
                expect(options.compileOptions).toBeUndefined();
                for (const path of lockPaths) await expect(acquireMasterInstanceLock(path)).rejects.toMatchObject({ code: 'held' });
                if (scenario === 'unknown-result') throw new ConfigurationStorageResultUnknownError('recoverInterruptedPublication');
                if (recovered) epoch += 1;
                const result = { status: epoch === 1 ? 'recovered' : 'blocked', reason_code: epoch === 1 ? null : 'worker_guard_missing',
                  revision: snapshot.revision, runtime_epoch: epoch, worker_count: 2, detail: 'private guard detail' } as const;
                return result;
              },
            };
          },
        });
        const response = await managementOptions()!.controlApi.handle(new Request('http://127.0.0.1/api/config/runtime'));
        if (scenario === 'foreground-lock-mismatch') {
          expect(response?.status).toBe(503);
          expect(runtimeRecovery).toMatchObject({ state: 'stopped', reason: 'ingress_lock_mismatch' });
          expect(events).toContain('ingress-lock-checked');
          for (const stage of ['budget-checked', 'claim', 'cold-start', 'catalog-open', 'ingress', 'ingress-connect', 'factory']) {
            expect(events).not.toContain(stage);
          }
          await handle.shutdown();
          return;
        }
        expect(events).toContain('ingress-lock-checked');
        expect(events.indexOf('ingress-lock-checked')).toBeLessThan(events.indexOf('claim'));
        if (scenario === 'unknown-result' || scenario === 'missing-provider') {
          expect(response?.status).toBe(503);
          expect(events).not.toContain('catalog-open');
          expect(events).not.toContain('ingress');
          expect(events).not.toContain('factory');
          if (scenario === 'unknown-result') {
            await expect(handle.shutdown()).rejects.toBeInstanceOf(AggregateError);
            for (const path of lockPaths) await expect(acquireMasterInstanceLock(path)).rejects.toMatchObject({ code: 'held' });
          } else {
            expect(events).not.toContain('cold-start');
            await handle.shutdown();
          }
          return;
        }
        expect(response?.status).toBe(200);
        expect(response?.headers.get('cache-control')).toBe('no-store');
        const status = await response!.json();
        expect(JSON.stringify(status)).not.toContain('private guard detail');
        expect(status.publication).toMatchObject({ target_revision: 7, target_worker_count: workerCount, serving_worker_count: 0,
          cold_start: scenario === 'foreground-matching-lock' ? null : {
            status: recovered ? 'recovered' : scenario === 'ingress-held' ? 'skipped' : 'blocked',
            reason_code: recovered ? null : scenario === 'ingress-held' ? 'ingress_instance_held' : 'worker_guard_missing',
            revision: 7, runtime_epoch: epoch, worker_count: 2 } });
        if (scenario === 'proof-blocked' || scenario === 'catalog-mismatch') {
          expect(status.publication.blocking_reason).toBe(scenario === 'catalog-mismatch' ? 'plugin_catalog_mismatch' : 'worker_guard_missing');
        }
        if (blockedWithSameCount) {
          expect(events).toContain('recover-existing-owner');
          expect(events).not.toContain('startup-configuration-write');
          expect(status.config.plugin_activations).toEqual([{ plugin_name: 'dependent' }]);
          ownerReleased = true;
          await runPublicationQueue!();
          const settled = await managementOptions()!.controlApi.handle(new Request('http://127.0.0.1/api/config/runtime'));
          expect(await settled!.json()).toMatchObject({ revision: 8, config: { plugin_activations: [
            { plugin_name: 'dependent' }, { plugin_name: 'request-logs' },
          ] }, publication: { owner: null, cold_start: { status: 'blocked', revision: 7 } } });
        }
        if (scenario === 'worker-count-mismatch') {
          expect(status.publication.blocking_reason).toBe('worker_count_mismatch_restart_required');
          expect(events).not.toContain('recover-existing-owner');
        }
        expect(factoryOptions()).toMatchObject({ runtimeWorkersDirectory: join(root, 'runtime', epoch === 1 ? 'workers-1' : 'workers') });
        expect(events).toContain('ingress-connect');
        if (scenario === 'ingress-held' || scenario === 'foreground-matching-lock') expect(events).not.toContain('cold-start');
        else await (await acquireMasterInstanceLock(ingressLockPath)).release();
        await handle.shutdown();
      } finally {
        handle?.removeSignalHandlers();
        runtimeRecovery.dispose();
        for (const lock of locks.reverse()) await lock.release();
        if (previousSecret === undefined) delete process.env.BUNGEE_PLUGIN_SECRETS_KEY;
        else process.env.BUNGEE_PLUGIN_SECRETS_KEY = previousSecret;
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  test.skipIf(process.platform !== 'linux')('refreshes the authenticated ingress binding without changing frozen publication proof', async () => {
    const previousSecret = process.env.BUNGEE_PLUGIN_SECRETS_KEY;
    const previousToken = process.env.BUNGEE_UPDATE_TOKEN;
    process.env.BUNGEE_PLUGIN_SECRETS_KEY = Buffer.alloc(32, 7).toString('base64');
    process.env.BUNGEE_UPDATE_TOKEN = 'fixture-same-pid-update';
    try {
      for (const scenario of ['matching-lock', 'invalid-ack', 'unheld-lock', 'recovered-ack'] as const) {
        const root = await mkdtemp(join(tmpdir(), 'bungee-ingress-binding-'));
        const configDbPath = join(root, 'bungee.db');
        const lockPath = join(root, 'ingress.instance.lock');
        const { dependencies, events } = fixture(undefined, true, true);
        let config: ConfigRepository | undefined;
        let guard: ReturnType<typeof armProcessLifetimeGuard> | undefined;
        let lock: MasterInstanceLock | undefined;
        let handle: Awaited<ReturnType<typeof startMasterComposition>> | undefined;
        let recoverIngress: (() => Promise<unknown>) | undefined;
        let replaceIngress: (() => Promise<unknown>) | undefined;
        try {
          config = ConfigRepository.open(configDbPath);
          const initial = config.getSnapshot();
          const pending = config.commit({ kind: 'config', mutation_id: 'pending-ingress-binding', expected_revision: initial.revision,
            created_at: 10, aggregate: initial.aggregate, target_worker_slots: scenario === 'recovered-ack' ? [] : [0, 1] });
          expect(pending.kind).toBe('committed');
          expect(config.getActivePublication()).toBeNull();
          lock = await acquireMasterInstanceLock(lockPath);
          if (scenario === 'unheld-lock') await lock.release();
          handle = await startMasterComposition({
            ...dependencies, hasWholeInstanceSupervisor: () => true,
            readOptions: () => ({ ...OPTIONS, configDbPath, configDbLockPath: `${configDbPath}.lock`, ingressInstanceLockPath: lockPath }),
            openRepository: async (path, options) => ({
              ...await dependencies.openRepository(path, options),
              getSnapshot: () => config!.getSnapshot(),
              getActivePublication: async () => config!.getActivePublication(),
              claimControllerWithCapability: async (_capability, controllerId, now) => config!.claimController(controllerId, now),
              bindIngressLock: async (path, expected) => {
                expect(events).toContain('ingress-connect');
                if (scenario !== 'recovered-ack') expect(events).not.toContain('factory');
                config!.bindIngressLock(path, expected);
              },
            }),
            createCoordinator: () => ({
              recoverAndPublish: async () => null,
              startCurrent: async () => ({ kind: 'startup_ready', serving: [] }),
              publish: async () => { throw new Error('unexpected fixture publication'); },
            }),
            createIngressController: options => {
              const ingress = dependencies.createIngressController!();
              const createCredential = () => {
                const credential = deriveSupervisionProcessKey(options.rootKey, options.instanceId, 'ingress', crypto.randomUUID(), crypto.randomUUID());
                guard = armProcessLifetimeGuard({ directory: join(root, 'runtime', 'ingress'), processInstanceId: credential.identity.process_instance_id });
                return credential;
              };
              let credential = createCredential();
              const writeAck = (key: Readonly<Uint8Array>) => writeProcessLifetimeHeldAck(`${options.instanceLockPath}.held`,
                { ...guard!.facts, held: true }, credential.identity.boot_nonce, key);
              writeAck(scenario === 'invalid-ack' || scenario === 'recovered-ack' ? Buffer.alloc(32, 1) : credential.process_key);
              recoverIngress = async () => {
                writeAck(credential.process_key);
                return options.onRecovered!({ kind: 'same_boot' });
              };
              replaceIngress = async () => {
                const previous = credential.identity;
                guard!.closeAfterChildExit();
                credential = createCredential();
                writeAck(credential.process_key);
                const event = { kind: 'new_boot' as const, token: 1, previous, current: credential.identity };
                options.onNewBootAccepted!(event);
                return options.onRecovered!(event);
              };
              ingress.attachedIngressIdentity = () => credential.identity;
              ingress.status = async () => ({ pid: process.pid, state: 'attached',
                registry: { active: null, prepared: null, retired: [], handoff: null } });
              ingress.fenceAndStatus = async () => ({ active: null, prepared: null, retired: [], handoff: null });
              return ingress;
            },
          });
          expect(events).toContain('worker/admission');
          if (scenario === 'recovered-ack') {
            const mutation = 'pending-ingress-binding';
            const liveProof = config.getDatabase().query('SELECT inode FROM runtime_ingress_locks');
            const frozenProof = config.getDatabase().query('SELECT drain_recovery_generation,inode FROM runtime_publication_ingress_locks');
            expect(liveProof.all()).toEqual([]);
            expect(config.claimPublicationTarget(HASH, 11)?.operation.mutation_id).toBe(mutation);
            await recoverIngress!();
            const firstInode = (await lstat(lockPath, { bigint: true })).ino.toString();
            expect(liveProof.all()).toEqual([{ inode: firstInode }]);
            config.beginPublication(mutation, 12);
            config.enterPublicationPrepare(mutation, initial.revision + 1, 13);
            config.markDraining(mutation, 14);
            expect(frozenProof.all()).toEqual([{ drain_recovery_generation: 0, inode: firstInode }]);

            await lock.release();
            await rename(lockPath, `${lockPath}.previous`);
            lock = await acquireMasterInstanceLock(lockPath);
            expect(await replaceIngress!()).toBe('complete');
            const nextInode = (await lstat(lockPath, { bigint: true })).ino.toString();
            expect(nextInode).not.toBe(firstInode);
            expect(liveProof.all()).toEqual([{ inode: nextInode }]);
            expect(frozenProof.all()).toEqual([{ drain_recovery_generation: 0, inode: firstInode }]);
          }
          await handle.shutdown();
          config.close();
          config = ConfigRepository.open(configDbPath);
          const binding = config.getDatabase().query('SELECT runtime_epoch,lock_path,device,inode FROM runtime_ingress_locks').all();
          const file = await lstat(lockPath, { bigint: true });
          expect(binding).toEqual(scenario === 'matching-lock' || scenario === 'recovered-ack' ? [{ runtime_epoch: 0, lock_path: lockPath,
            device: file.dev.toString(), inode: file.ino.toString() }] : []);
          expect(config.getSnapshot().revision).toBe(initial.revision + 1);
        } finally {
          handle?.removeSignalHandlers();
          config?.close();
          await lock?.release();
          guard?.closeAfterChildExit();
          await rm(root, { recursive: true, force: true });
        }
      }
    } finally {
      if (previousSecret === undefined) delete process.env.BUNGEE_PLUGIN_SECRETS_KEY;
      else process.env.BUNGEE_PLUGIN_SECRETS_KEY = previousSecret;
      if (previousToken === undefined) delete process.env.BUNGEE_UPDATE_TOKEN;
      else process.env.BUNGEE_UPDATE_TOKEN = previousToken;
    }
  });

  test('fails on an occupied management port before constructing ingress or workers', async () => {
    const previousSecret = process.env.BUNGEE_PLUGIN_SECRETS_KEY;
    process.env.BUNGEE_PLUGIN_SECRETS_KEY = Buffer.alloc(32, 7).toString('base64');
    try {
      const { dependencies, events } = fixture('listener', true, true);
      await expect(startMasterComposition(dependencies)).rejects.toThrow('failed:listener');
      expect(events).not.toContain('ingress');
      expect(events).not.toContain('factory');
    } finally {
      if (previousSecret === undefined) delete process.env.BUNGEE_PLUGIN_SECRETS_KEY;
      else process.env.BUNGEE_PLUGIN_SECRETS_KEY = previousSecret;
    }
  });

  test('no control catalog leaves the internal route absent and bypasses management handlers', async () => {
    const previousSecret = process.env.BUNGEE_PLUGIN_SECRETS_KEY;
    process.env.BUNGEE_PLUGIN_SECRETS_KEY = Buffer.alloc(32, 7).toString('base64');
    try {
      const { dependencies, managementOptions } = fixture(undefined, true, true);
      await startMasterComposition(dependencies);
      const options = managementOptions();
      let controlCalls = 0;
      const response = await handleManagementRequest(
        new Request('http://127.0.0.1/__bungee/internal/plugin-control/v1'),
        {
          profile: 'management',
          controlApi: { handle: async () => { controlCalls += 1; return null; } },
        },
      );
      expect(response.status).toBe(404);
      expect(controlCalls).toBe(0);
    } finally {
      if (previousSecret === undefined) delete process.env.BUNGEE_PLUGIN_SECRETS_KEY;
      else process.env.BUNGEE_PLUGIN_SECRETS_KEY = previousSecret;
    }
  });

  test('claims the durable controller epoch before any ingress discovery', async () => {
    const original = process.env.BUNGEE_PLUGIN_SECRETS_KEY;
    process.env.BUNGEE_PLUGIN_SECRETS_KEY = Buffer.alloc(32, 7).toString('base64');
    try {
      const { dependencies, events } = fixture(undefined, true, true);
      const handle = await startMasterComposition(dependencies);
      expect(events.indexOf('claim')).toBeGreaterThan(events.indexOf('access-lock'));
      expect(events.indexOf('claim')).toBeLessThan(events.indexOf('ingress'));
      expect(events.indexOf('ingress-connect')).toBeGreaterThan(events.indexOf('claim'));
      handle.removeSignalHandlers();
    } finally {
      if (original === undefined) delete process.env.BUNGEE_PLUGIN_SECRETS_KEY;
      else process.env.BUNGEE_PLUGIN_SECRETS_KEY = original;
    }
  });

  test('passes only the authenticated ingress rate-limit session to the factory', async () => {
    const original = process.env.BUNGEE_PLUGIN_SECRETS_KEY;
    process.env.BUNGEE_PLUGIN_SECRETS_KEY = Buffer.alloc(32, 7).toString('base64');
    try {
      const { dependencies, factoryOptions } = fixture(undefined, true, true);
      await startMasterComposition(dependencies);
      expect(factoryOptions()).toMatchObject({
        rateLimitSession: {
          supervisionPort: 3010,
          expectedIngress: {
            process_instance_id: '70000000-0000-4000-8000-000000000001',
            boot_nonce: '70000000-0000-4000-8000-000000000002',
          },
        },
      });
    } finally {
      if (original === undefined) delete process.env.BUNGEE_PLUGIN_SECRETS_KEY;
      else process.env.BUNGEE_PLUGIN_SECRETS_KEY = original;
    }
  });

  test('refuses to construct a worker factory without an authenticated ingress session', async () => {
    const original = process.env.BUNGEE_PLUGIN_SECRETS_KEY;
    process.env.BUNGEE_PLUGIN_SECRETS_KEY = Buffer.alloc(32, 7).toString('base64');
    try {
      const { dependencies } = fixture(undefined, true, true, false);
      await expect(startMasterComposition(dependencies)).rejects.toThrow('ingress rate-limit session is not authenticated');
    } finally {
      if (original === undefined) delete process.env.BUNGEE_PLUGIN_SECRETS_KEY;
      else process.env.BUNGEE_PLUGIN_SECRETS_KEY = original;
    }
  });

  test('passes the exact current worker factory options', async () => {
    const { dependencies, factoryOptions } = fixture();
    await startMasterComposition(dependencies);

    expect(factoryOptions()).toMatchObject({
      launch: { source: 'source', executable: '/bun', args: ['/work/packages/core/src/main.ts'] },
      transportSecret: Buffer.alloc(32).toString('base64url'),
      accessLogDbPath: '/work/logs/access.db',
      configDbPath: '/work/data/bungee.db',
      shutdownTimeoutMs: 105,
      runtimeWorkersDirectory: resolve('/work/data/bungee.db', '..', 'runtime', 'workers'),
      authority: { controller_epoch: 0, controller_id: '00000000-0000-4000-8000-000000000000' },
      cwd: '/work',
    });
  });

  test('arms only after startup and drains the daemon RPC through one shutdown path', async () => {
    const original = process.env.BUNGEE_PLUGIN_SECRETS_KEY;
    process.env.BUNGEE_PLUGIN_SECRETS_KEY = Buffer.alloc(32, 7).toString('base64');
    try {
      const { dependencies, events, managementOptions, controlOptions } = fixture(undefined, true, true);
      const transitions: string[] = [];
      let armedMetadata: DaemonMetadataV1 | undefined;
      const signalListeners = new Map<'SIGINT' | 'SIGTERM', () => void>();
      const signalSource = {
        on(signal: 'SIGINT' | 'SIGTERM', listener: () => void) { signalListeners.set(signal, listener); },
        off(signal: 'SIGINT' | 'SIGTERM', listener: () => void) {
          if (signalListeners.get(signal) === listener) signalListeners.delete(signal);
        },
        emit(signal: 'SIGINT' | 'SIGTERM') { signalListeners.get(signal)?.(); },
      };
      const metadata = {
        schema: 'bungee-daemon-metadata-v1', state: 'starting', launcher_pid: process.pid,
        boot_nonce: 'abcdef12-3456-7890-abcd-ef1234567890', shutdown_secret: 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8',
        executable: '/bun', entrypoint: '/work/packages/core/src/main.ts', pid: process.pid,
        instance_id: null, management_host: null, management_port: null,
      } as const;
      const daemonBootstrap = {
        metadataPath: '/work/run/daemon.json', bootNonce: metadata.boot_nonce, shutdownSecret: metadata.shutdown_secret,
        pid: process.pid, metadata,
        store: {
          file: { runtimeDirectory: '/work/run' },
          read: async () => metadata,
          transition: async (_path: string, input: { next: any }) => {
            transitions.push(input.next.state);
            if (input.next.state === 'armed') armedMetadata = input.next;
            return input.next;
          },
          deleteForMaster: async () => { transitions.push('absent'); return true; },
        },
      } as unknown as DaemonBootstrap;
      const handle = await startMasterComposition({
        ...dependencies,
        installSignalHandlers: (runtime) => installMasterSignalHandlers({
          runtime, source: signalSource, onError: () => undefined,
        }),
      }, daemonBootstrap);
      expect(transitions).toEqual(['armed']);
      expect(armedMetadata).toMatchObject({
        instance_id: '11111111-1111-4111-8111-111111111111',
        management_host: '127.0.0.1', management_port: 3011,
      });
       const options = controlOptions()!;
      expect(options.daemonControl).toBeDefined();
      let settle: (() => void | Promise<void>) | undefined;
      const response = await options.daemonControl.handle(new Request(`http://127.0.0.1${DAEMON_SHUTDOWN_PATH}`, {
        method: 'POST',
        headers: {
          [DAEMON_AUTHORIZATION_HEADER]: `Bearer ${metadata.shutdown_secret}`,
          [DAEMON_BOOT_HEADER]: metadata.boot_nonce,
          [DAEMON_INSTANCE_HEADER]: '11111111-1111-4111-8111-111111111111',
          [DAEMON_PID_HEADER]: String(process.pid),
          'content-length': '0',
        },
      }), { onResponseSettled: (callback: () => void | Promise<void>) => { settle = callback; } });
      expect(response.status).toBe(202);
      const tracked = trackManagementResponse(response, () => { void settle?.(); });
      expect(events).not.toContain('runtime.shutdown');
      expect(await tracked.text()).toBe(JSON.stringify({ status: 'accepted', boot_nonce: metadata.boot_nonce, instance_id: '11111111-1111-4111-8111-111111111111', pid: metadata.pid }));
      const shutdown = handle.shutdown();
      expect(shutdown).toBe(handle.runtime.shutdown());
      signalSource.emit('SIGTERM');
      expect(shutdown).toBe(handle.shutdown());
      await shutdown;
      expect(events.filter((event) => event === 'runtime.shutdown')).toHaveLength(1);
      expect(transitions).toEqual(['armed', 'stopping', 'absent']);
      handle.removeSignalHandlers();
    } finally {
      if (original === undefined) delete process.env.BUNGEE_PLUGIN_SECRETS_KEY;
      else process.env.BUNGEE_PLUGIN_SECRETS_KEY = original;
    }
  });

  test('does not return a handle when shutdown races the armed metadata transition', async () => {
    const original = process.env.BUNGEE_PLUGIN_SECRETS_KEY;
    process.env.BUNGEE_PLUGIN_SECRETS_KEY = Buffer.alloc(32, 7).toString('base64');
    try {
      const { dependencies, events, managementOptions, controlOptions } = fixture(undefined, true, true);
      const transitions: string[] = [];
      const arm = deferred<void>();
      let armStarted = false;
      const metadata = {
        schema: 'bungee-daemon-metadata-v1', state: 'starting', launcher_pid: process.pid,
        boot_nonce: 'abcdef12-3456-7890-abcd-ef1234567890', shutdown_secret: 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8',
        executable: '/bun', entrypoint: '/work/packages/core/src/main.ts', pid: process.pid,
        instance_id: null, management_host: null, management_port: null,
      } as const;
      const daemonBootstrap = {
        metadataPath: '/work/run/daemon.json', bootNonce: metadata.boot_nonce, shutdownSecret: metadata.shutdown_secret,
        pid: process.pid, metadata,
        store: {
          file: { runtimeDirectory: '/work/run' },
          read: async () => metadata,
          transition: async (_path: string, input: { next: any }) => {
            transitions.push(input.next.state);
            if (input.next.state === 'armed') { armStarted = true; await arm.promise; }
            return input.next;
          },
          deleteForMaster: async () => { transitions.push('absent'); return true; },
        },
      } as unknown as DaemonBootstrap;
      const startup = startMasterComposition(dependencies, daemonBootstrap);
      while (!armStarted) await new Promise((resolve) => setTimeout(resolve, 0));
       const options = controlOptions()!;
      let settle: (() => void | Promise<void>) | undefined;
      const response = await options.daemonControl.handle(new Request(`http://127.0.0.1${DAEMON_SHUTDOWN_PATH}`, {
        method: 'POST',
        headers: {
          [DAEMON_AUTHORIZATION_HEADER]: `Bearer ${metadata.shutdown_secret}`,
          [DAEMON_BOOT_HEADER]: metadata.boot_nonce,
          [DAEMON_INSTANCE_HEADER]: '11111111-1111-4111-8111-111111111111',
          [DAEMON_PID_HEADER]: String(process.pid),
          'content-length': '0',
        },
      }), { onResponseSettled: (callback: () => void | Promise<void>) => { settle = callback; } });
      expect(response.status).toBe(202);
      const tracked = trackManagementResponse(response, () => { void settle?.(); });
      expect(events).not.toContain('runtime.shutdown');
      await tracked.text();
      expect(events).toContain('runtime.shutdown');
      arm.resolve();
      await expect(startup).rejects.toMatchObject({ code: 'startup_cancelled' });
      expect(transitions).toEqual(['armed', 'stopping', 'absent']);
    } finally {
      if (original === undefined) delete process.env.BUNGEE_PLUGIN_SECRETS_KEY;
      else process.env.BUNGEE_PLUGIN_SECRETS_KEY = original;
    }
  });

  test('starts runtime first and keeps armed metadata when stopping transition rejects', async () => {
    const original = process.env.BUNGEE_PLUGIN_SECRETS_KEY;
    process.env.BUNGEE_PLUGIN_SECRETS_KEY = Buffer.alloc(32, 7).toString('base64');
    try {
      const { dependencies, events } = fixture(undefined, true, true);
      const evidence = daemonBootstrapForTest({ stoppingError: new Error('stopping failed'), timeline: events });
      const handle = await startMasterComposition(dependencies, evidence.bootstrap);
      await expect(handle.shutdown()).rejects.toThrow('master shutdown failed');
      expect(events).toContain('runtime.shutdown');
      expect(events.indexOf('runtime.shutdown')).toBeLessThan(events.indexOf('transition:stopping'));
      expect(evidence.transitions).toEqual(['armed', 'stopping']);
      expect(evidence.diskMetadata()?.state).toBe('armed');
      expect(evidence.transitions).not.toContain('delete');
      handle.removeSignalHandlers();
    } finally {
      if (original === undefined) delete process.env.BUNGEE_PLUGIN_SECRETS_KEY;
      else process.env.BUNGEE_PLUGIN_SECRETS_KEY = original;
    }
  });

  test('retains stopping metadata when runtime cleanup rejects', async () => {
    const original = process.env.BUNGEE_PLUGIN_SECRETS_KEY;
    process.env.BUNGEE_PLUGIN_SECRETS_KEY = Buffer.alloc(32, 7).toString('base64');
    try {
      const { dependencies } = fixture(undefined, true, true, true, new Error('runtime failed'));
      const evidence = daemonBootstrapForTest();
      const handle = await startMasterComposition(dependencies, evidence.bootstrap);
      await expect(handle.shutdown()).rejects.toThrow('master shutdown failed');
      expect(evidence.transitions).toEqual(['armed', 'stopping']);
      expect(evidence.diskMetadata()?.state).toBe('stopping');
      expect(evidence.transitions).not.toContain('delete');
      handle.removeSignalHandlers();
    } finally {
      if (original === undefined) delete process.env.BUNGEE_PLUGIN_SECRETS_KEY;
      else process.env.BUNGEE_PLUGIN_SECRETS_KEY = original;
    }
  });

  test('rejects shutdown and preserves stopping metadata when deletion is unconfirmed or fails', async () => {
    const original = process.env.BUNGEE_PLUGIN_SECRETS_KEY;
    process.env.BUNGEE_PLUGIN_SECRETS_KEY = Buffer.alloc(32, 7).toString('base64');
    try {
      for (const options of [{ deleteResult: false }, { deleteError: new Error('delete failed') }]) {
        const { dependencies } = fixture(undefined, true, true);
        const evidence = daemonBootstrapForTest(options);
        const handle = await startMasterComposition(dependencies, evidence.bootstrap);
        await expect(handle.shutdown()).rejects.toThrow();
        expect(evidence.transitions).toEqual(['armed', 'stopping', 'delete']);
        expect(evidence.diskMetadata()?.state).toBe('stopping');
        handle.removeSignalHandlers();
      }
    } finally {
      if (original === undefined) delete process.env.BUNGEE_PLUGIN_SECRETS_KEY;
      else process.env.BUNGEE_PLUGIN_SECRETS_KEY = original;
    }
  });

  test('uses startup cleanup and removes signals when arming rejects', async () => {
    const original = process.env.BUNGEE_PLUGIN_SECRETS_KEY;
    process.env.BUNGEE_PLUGIN_SECRETS_KEY = Buffer.alloc(32, 7).toString('base64');
    try {
      const { dependencies, events, workerDisconnects } = fixture(undefined, false, true, true, undefined, true);
      let removeCalls = 0;
      const source = {
        on() {},
        off() { removeCalls += 1; },
      };
      const armError = new Error('armed transition failed');
      const evidence = daemonBootstrapForTest({ armError, timeline: events });
      const handleDependencies = {
        ...dependencies,
        installSignalHandlers: (runtime: { shutdown(): Promise<void> }) => installMasterSignalHandlers({
          runtime,
          source,
          onError: () => undefined,
        }),
      };
      const failure = await startMasterComposition(handleDependencies, evidence.bootstrap).catch((error: unknown) => error);
      expect(failure).toBe(armError);
      await Promise.resolve();
      expect(events).toContain('management.close');
      expect(events).toContain('ingress.cleanup:preserved');
      // Preserved workers with a durable ingress origin are handed off via descriptor
      // disconnect only: no shutdown, no terminate, no ownership release.
      expect(workerDisconnects()).toBe(1);
      expect(events).not.toContain('factory.shutdown');
      expect(events).not.toContain('workers.terminate');
      expect(events).toContain('repository.close');
      expect(events).toContain('access-lock.release');
      expect(events).toContain('config-lock.release');
      expect(events).not.toContain('lock.retained');
      expect(evidence.transitions).toEqual(['armed']);
      expect(removeCalls).toBe(2);
    } finally {
      if (original === undefined) delete process.env.BUNGEE_PLUGIN_SECRETS_KEY;
      else process.env.BUNGEE_PLUGIN_SECRETS_KEY = original;
    }
  });

  test('a daemon startup failure rejects and releases resources instead of staying stopped', async () => {
    const original = process.env.BUNGEE_PLUGIN_SECRETS_KEY;
    process.env.BUNGEE_PLUGIN_SECRETS_KEY = Buffer.alloc(32, 7).toString('base64');
    try {
      for (const failsBeforeArming of [false, true]) {
        const { dependencies, events, workerDisconnects } = fixture(undefined, false, true, true, undefined, true);
        const exits: number[] = [];
        const runtimeRecovery = new ComponentRecovery('daemon-startup-recovery', 'fixture-boot', {
          nowNs: () => 1n, supervisor: true, timer: { arm: () => {}, dispose: () => {} },
          exit: (code) => { exits.push(code); }, sleep: async () => {},
        });
        let removeCalls = 0;
        const source = { on() {}, off() { removeCalls += 1; } };
        // Before arming: the startup gate itself reports a stopped budget. Nothing may be
        // consumed or exited for it, and its keeper must not outlive the failed start.
        // After arming: the armed metadata transition cannot be persisted.
        const gate = failsBeforeArming
          ? { kind: 'stopped' as const, reason: 'restart_budget_exhausted', budget: null }
          : { kind: 'ready' as const, budget: null };
        const armError = new Error('armed transition failed');
        const evidence = daemonBootstrapForTest(failsBeforeArming ? {} : { armError, timeline: events });
        const openRepository = dependencies.openRepository as (path: string, options: never) => Promise<Record<string, unknown>>;
        const handleDependencies = {
          ...dependencies,
          runtimeRecovery,
          openRepository: async (path: string, options: never) => ({
            ...await openRepository(path, options), getRuntimeRecoveryStartupGate: async () => gate,
          }),
          installSignalHandlers: (runtime: { shutdown(): Promise<void> }) => installMasterSignalHandlers({
            runtime,
            source,
            onError: () => undefined,
          }),
        } as unknown as MasterProcessDependencies;
        const failure = await startMasterComposition(handleDependencies, evidence.bootstrap).catch((error: unknown) => error);
        // The launcher polls for an exited child, so the start must reject rather than
        // return a stopped handle that keeps the process alive.
        expect(failure).toBeInstanceOf(Error);
        expect(String(failure)).toContain(failsBeforeArming ? 'restart_budget_exhausted' : 'armed transition failed');
        // No whole-instance exit is requested for a daemon start: the launcher owns the
        // failed launch once it observes the exit, and no stopped keepalive survives it.
        expect(exits).toEqual([]);
        expect(runtimeRecovery.canRestart()).toBe(false);
        expect(evidence.transitions).toEqual(failsBeforeArming ? [] : ['armed']);
        // Instance locks are released by the failing start itself.
        expect(events).toContain('config-lock.release');
        expect(events).toContain('access-lock.release');
        expect(events).not.toContain('lock.retained');
        if (!failsBeforeArming) {
          expect(events).toContain('management.close');
          expect(events).toContain('repository.close');
          expect(workerDisconnects()).toBe(1);
          expect(removeCalls).toBe(2);
        }
      }
    } finally {
      if (original === undefined) delete process.env.BUNGEE_PLUGIN_SECRETS_KEY;
      else process.env.BUNGEE_PLUGIN_SECRETS_KEY = original;
    }
  });

  test('startup cleanup without a disposition shuts workers down and demands exact exit proof', async () => {
    const original = process.env.BUNGEE_PLUGIN_SECRETS_KEY;
    process.env.BUNGEE_PLUGIN_SECRETS_KEY = Buffer.alloc(32, 7).toString('base64');
    try {
      for (const workerExitConfirmed of [true, false]) {
        const { dependencies, events, workerDisconnects } = fixture(
          undefined, workerExitConfirmed, true, true, undefined, true, false,
        );
        const armError = new Error('armed transition failed');
        const evidence = daemonBootstrapForTest({ armError, timeline: events });
        const failure = await startMasterComposition(dependencies, evidence.bootstrap).catch((error: unknown) => error);
        const flattened: string[] = [];
        const walk = (error: unknown): void => {
          if (error instanceof AggregateError) {
            flattened.push(String(error));
            for (const inner of error.errors) walk(inner);
          } else if (error instanceof Error) flattened.push(String(error));
        };
        walk(failure);
        // An undefined disposition means no durable ingress owner accepted the workers:
        // the master must shut them down itself instead of handing off descriptors.
        expect(events).toContain('factory.shutdown');
        expect(workerDisconnects()).toBe(0);
        expect(events).not.toContain('workers.forget');
        // Without exact per-PID exit proof the cleanup fails closed.
        expect(flattened.some((text) => text.includes('did not produce exact exit proof')))
          .toBe(workerExitConfirmed ? false : true);
      }
    } finally {
      if (original === undefined) delete process.env.BUNGEE_PLUGIN_SECRETS_KEY;
      else process.env.BUNGEE_PLUGIN_SECRETS_KEY = original;
    }
  });

  test('returns the exact current master process handle shape', async () => {
    const { dependencies, managementOptions } = fixture();
    const processHandle = await startMasterComposition(dependencies);

    expect(Object.keys(processHandle)).toEqual(['shutdownForUpdate', 'updateReadiness', 'runtime', 'shutdown', 'removeSignalHandlers']);
    expect(managementOptions()!.daemonControl).toBeUndefined();
  });

  test('attempts a save without requiring ingress readiness', async () => {
    const { dependencies, managementOptions } = fixture(undefined, true, false, true, undefined, true);
    const processHandle = await startMasterComposition(dependencies);
    try {
      const controlApi = managementOptions()?.controlApi;
      if (controlApi === undefined) throw new Error('composed control API missing');
      const response = await controlApi.handle(new Request('http://127.0.0.1/api/config', {
        method: 'PUT',
        body: JSON.stringify({ expected_revision: 7,
          aggregate: { logical_configuration: { services: [], routes: [], plugins: [] }, plugin_activations: [] },
          mutation_id: 'composition-readiness' }),
      }));
      // The storage call is reached even though ingress readiness is unavailable.
      expect(response?.status).toBe(503);
      expect(await response?.json()).toMatchObject({ error: 'repository_unavailable' });
    } finally {
      processHandle.removeSignalHandlers();
    }
  });

  test('anonymous management fails closed on a repository read failure', async () => {
    const previousSecret = process.env.BUNGEE_PLUGIN_SECRETS_KEY;
    process.env.BUNGEE_PLUGIN_SECRETS_KEY = Buffer.alloc(32, 7).toString('base64');
    let processHandle: Awaited<ReturnType<typeof startMasterComposition>> | undefined;
    try {
      const { dependencies, managementOptions, failNextReadinessSnapshot } = fixture(undefined, true, true, true, undefined, true);
      processHandle = await startMasterComposition(dependencies);
      const controlApi = managementOptions()?.controlApi;
      if (controlApi === undefined) throw new Error('composed control API missing');
      const body = new TextEncoder().encode(JSON.stringify({expected_revision:7,
        aggregate:{logical_configuration:{services:[],routes:[],plugins:[]},plugin_activations:[]},
        mutation_id:'composition-readiness-repository-failure'}));
      const response = await controlApi.handle(new Request('http://127.0.0.1/api/config', {
        method: 'PUT',
        // Guard reads complete before the body is consumed; fail the configuration read itself.
        body: new ReadableStream<Uint8Array>({pull(controller) {
          failNextReadinessSnapshot();controller.enqueue(body);controller.close();
        }}, {highWaterMark:0}),
      }));
      expect(response?.status).toBe(503);
      expect(await response?.json()).toMatchObject({ error: 'repository_unavailable' });
    } finally {
      processHandle?.removeSignalHandlers();
      if (previousSecret === undefined) delete process.env.BUNGEE_PLUGIN_SECRETS_KEY;
      else process.env.BUNGEE_PLUGIN_SECRETS_KEY = previousSecret;
    }
  });

  test('closes constructed resources in reverse at every failed boundary', async () => {
    const stages: Stage[] = [
      'config-lock', 'access-lock', 'migration', 'resolver', 'catalog', 'repository', 'plugin-lock', 'admission',
      'launch', 'factory', 'coordinator', 'listener', 'runtime',
      'generation', 'runtime-start', 'signals',
    ];
    for (const stage of stages) {
      const { dependencies, events } = fixture(stage);
      let failure: unknown;
      try {
        await startMasterComposition(dependencies);
      } catch (error) {
        failure = error;
      }
      expect(failure).toBeInstanceOf(Error);
      if (failure instanceof Error) expect(failure.message).toContain(`failed:${stage}`);
      if (events.includes('runtime.shutdown')) {
        expect(events.indexOf('runtime.shutdown')).toBeLessThan(events.indexOf('master-control.close'));
      } else if (events.includes('factory.shutdown')) {
        expect(events.slice(-5)).toEqual([
          'admission.clear', 'factory.shutdown', 'repository.close',
          'access-lock.release', 'config-lock.release',
        ]);
      } else if (events.includes('repository')) {
        expect(events.slice(-2)).toEqual(['access-lock.release', 'config-lock.release']);
      }
    }
  });

  test('disconnects workers without shutting down adopted state when construction fails', async () => {
    const { dependencies, events } = fixture('coordinator', false);
    let failure: unknown;
    try {
      await startMasterComposition(dependencies);
    } catch (error) {
      failure = error;
    }

    expect(failure).toBeInstanceOf(Error);
    expect(events).toContain('config-lock.release');
    expect(events).toContain('access-lock.release');
    expect(events).not.toContain('factory.shutdown');
  });

  test('releases the config lock when access database lock acquisition fails', async () => {
    const { dependencies, events } = fixture('access-lock');

    const failure = await startMasterComposition(dependencies).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(Error);
    if (failure instanceof Error) expect(failure.message).toContain('failed:access-lock');
    expect(events).toEqual(['options', 'config-lock', 'access-lock', 'config-lock.release']);
  });

  test('retains instance locks when stats initialization cannot close its database', async () => {
    const { dependencies, events } = fixture();
    const failure = new MasterStatsInitializationError(new Error('pragma failed'), new Error('close failed'));

    await expect(startMasterComposition({ ...dependencies, createMasterStats: () => { throw failure; } })).rejects.toBeInstanceOf(AggregateError);
    expect(events).not.toContain('access-lock.release');
    expect(events).not.toContain('config-lock.release');
  });
});

function recoverySnapshot() {
  return {
    revision: 7,
    content_hash: HASH,
    aggregate: { logical_configuration: { services: [], routes: [] }, plugin_activations: [] },
  } as never;
}

function recoveryWorker(process: ConfigPublicationWorkerProcess): ServingConfigWorker {
  return {
    process,
    boot_nonce: '40000000-0000-4000-8000-000000000001',
    revision: 7,
    content_hash: HASH,
    plugin_catalog_hash: HASH,
    publication: null,
    private_port: 41_234,
  };
}

function deferred<T>(): { readonly promise: Promise<T>; readonly resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((next) => { resolve = next; });
  return { promise, resolve };
}

function daemonBootstrapForTest(options: {
  readonly armError?: Error;
  readonly stoppingError?: Error;
  readonly deleteResult?: boolean;
  readonly deleteError?: Error;
  readonly timeline?: string[];
} = {}): {
  readonly bootstrap: DaemonBootstrap;
  readonly transitions: string[];
  readonly diskMetadata: () => DaemonMetadataV1 | null;
} {
  const metadata: DaemonMetadataV1 = {
    schema: 'bungee-daemon-metadata-v1', state: 'starting', launcher_pid: process.pid,
    boot_nonce: 'abcdef12-3456-7890-abcd-ef1234567890', shutdown_secret: 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8',
    executable: '/bun', entrypoint: '/work/packages/core/src/main.ts', pid: process.pid,
    instance_id: null, management_host: null, management_port: null,
  };
  let persisted: DaemonMetadataV1 | null = metadata;
  const transitions: string[] = [];
  const bootstrap = {
    metadataPath: '/work/run/daemon.json', bootNonce: metadata.boot_nonce, shutdownSecret: metadata.shutdown_secret,
    pid: process.pid, metadata,
    store: {
      file: { runtimeDirectory: '/work/run' },
      read: async () => persisted ?? metadata,
      transition: async (_path: string, input: { next: DaemonMetadataV1 }) => {
        transitions.push(input.next.state);
        options.timeline?.push(`transition:${input.next.state}`);
        if (input.next.state === 'armed' && options.armError !== undefined) {
          options.timeline?.push('failure:daemon-arm');
          throw options.armError;
        }
        if (input.next.state === 'stopping' && options.stoppingError !== undefined) throw options.stoppingError;
        persisted = input.next;
        return input.next;
      },
      deleteForMaster: async () => {
        transitions.push('delete');
        options.timeline?.push('delete');
        if (options.deleteError !== undefined) throw options.deleteError;
        if (options.deleteResult === false) return false;
        persisted = null;
        return true;
      },
    },
  } as unknown as DaemonBootstrap;
  return { bootstrap, transitions, diskMetadata: () => persisted };
}

function recoveryDependencies(input: {
  readonly withIngress?: boolean;
  readonly realRuntime?: boolean;
  readonly primeRuntime?: boolean;
  readonly getActivePublication?: () => unknown;
  readonly getSnapshot?: () => RepositorySnapshot;
  readonly getCurrentRecovery?: () => unknown;
  readonly publish?: () => Promise<unknown>;
  readonly recoverAndPublish?: (options: { readonly admission: { prepare(workers: readonly ServingConfigWorker[]): Promise<{ commit(): Promise<void> }> } }) => Promise<unknown>;
  readonly startCurrent?: (options: { readonly admission: { prepare(workers: readonly ServingConfigWorker[]): Promise<{ commit(): Promise<void> }> } }, serving: ServingConfigWorker) => Promise<unknown>;
  readonly retireForIngressBootChange?: (process: ConfigPublicationWorkerProcess, broadcastExit: () => void, record: (event: string) => void) => Promise<unknown>;
  readonly localPrepare?: (workers: readonly ServingConfigWorker[], signal?: AbortSignal) => Promise<PreparedWorkerAdmission>;
  readonly remotePrepare?: (workers: readonly ServingConfigWorker[], signal?: AbortSignal) => Promise<PreparedWorkerAdmission>;
  readonly rateLimitSession?: (token?: number) => unknown;
  readonly fenceAndStatus?: (token?: number) => Promise<unknown>;
}) {
  const events: string[] = [];
  const snapshot = input.getSnapshot?.() ?? recoverySnapshot();
  const process = {
    slot: 0,
    identity: {
      master_generation: '10000000-0000-4000-8000-000000000001',
      worker_instance_id: '20000000-0000-4000-8000-000000000001',
      worker_slot: 0,
    },
    pid: 50_000,
    send: async () => undefined,
    subscribeMessage: () => () => undefined,
    subscribeExit: () => () => undefined,
    terminate: async () => { events.push('terminate'); },
  } as ConfigPublicationWorkerProcess;
  const serving = { ...recoveryWorker(process), revision: snapshot.revision, content_hash: snapshot.content_hash };
  let admitted: readonly ServingConfigWorker[] = [];
  let ingressOptions: { onRecovered?: (event: unknown) => Promise<unknown>; onNewBootAccepted?: (event: unknown) => void } | undefined;
  let runtimeReady = false;
  let runtime: { start(): Promise<void>; shutdown(): Promise<void>; reportAsynchronousFailure(error: Error): void };
  let composedCoordinator: MasterProcessCoordinator | undefined;
  let composedAdmission: { prepare(workers: readonly ServingConfigWorker[], signal?: AbortSignal): Promise<PreparedWorkerAdmission> } | undefined;
  let recoveryGate: {
    readonly generation: number;
    readonly isActive: () => boolean;
    readonly signal: AbortSignal;
    readonly activate: () => number;
    readonly release: (generation: number) => void;
    readonly cancel: () => void;
  } | undefined;
  let exitListener: ((process: ConfigPublicationWorkerProcess) => void) | undefined;
  let fatalCount = 0;
  let reports = 0;
  let recoveryReads = 0;
  let latestRateLimitSession: unknown;
  let publishedVersion = 0;
  let preparedAdmission: {admission_sequence:number}|null = null;
  const repository = {
    getManagementProtection: () => ANONYMOUS_MANAGEMENT_PROTECTION,
    refreshControlProjection: async (): Promise<ControlProjection> => ({snapshot:repository.getSnapshot(),managementProtection:ANONYMOUS_MANAGEMENT_PROTECTION}),
    getSnapshot: () => input.getSnapshot?.() ?? snapshot,
    getActivePublication: async () => input.getActivePublication?.() ?? null,
    // Recovery fixtures inject an owner independently of the background publication queue.
    claimPublicationTarget: async (): Promise<unknown> => null,
    requestPublicationCancellation: async () => { throw new Error('unused fake method'); },
    enterPublicationPrepare: async () => ({ kind: 'granted' as const, operation: {} as never }),
    recordPublicationCandidateExit: async () => undefined,
    confirmPublicationCandidateExited: async () => { throw new Error('unused fake method'); },
    getOutstandingPublicationCandidates: async () => [],
    registerWorkerLaunch: async () => { throw new Error('unused fake method'); },
    fenceWorkerLaunchNotStarted: async () => { throw new Error('unused fake method'); },
    recordWorkerLaunchAdmitted: async () => { throw new Error('unused fake method'); },
    recordWorkerLaunchExit: async () => { throw new Error('unused fake method'); },
    recordWorkerLaunchCapacityReclaimed: async () => { throw new Error('unused fake method'); },
    getWorkerLaunch: async () => null,
    getWorkerLaunchAllocationFacts: async () => null,
    getWorkerLaunchInventory: async () => [],
    getPublicationRecoveryBarrier: async (excludeRecoveryId: string | null = null) => {
      const current = input.getCurrentRecovery?.() as
        { readonly recovery_id?: string; readonly state?: string; readonly final_reason_code?: string | null } | null | undefined;
      if (current === null || current === undefined || current.recovery_id === excludeRecoveryId) return null;
      return current.state === 'scheduled' || current.state === 'running'
        || (current.state === 'stopped' && current.final_reason_code === 'safety_outcome_unknown')
        ? current : null;
    },
    getUnsettledWorkerLaunches: async () => [],
    getServingSnapshot: async () => null,
    appendServingSnapshot: async () => { events.push('append'); },
    getOperationState: async () => null,
    getCurrentOperationState: async () => null,
    getCurrentRecovery: async () => { recoveryReads += 1; return input.getCurrentRecovery?.() ?? null; },
    getRecovery: async () => null,
    getSupervisionState: () => ({}),
    beginPublication: () => null,
    beginWorkerAttempt: () => null,
    beginDrainingRecovery: () => null,
    recordWorkerResult: () => null,
    markDraining: () => null,
    finalizePublication: () => null,
    commit: () => null,
    close: async () => undefined,
    claimControllerWithCapability: async () => ({
      instance_id: '11111111-1111-4111-8111-111111111111', controller_epoch: 1,
      current_controller_id: '00000000-0000-4000-8000-000000000001', updated_at: 1,
    }),
  };
  const admission = {
    prepare: async (workers: readonly ServingConfigWorker[], signal?: AbortSignal) => input.localPrepare?.(workers, signal) ?? ({
        commit: async () => { admitted = workers; },
        abort: async () => undefined,
        releaseRetiredAfterExitProof: async () => undefined, handoffStatus: async () => ({ retired_id: `sha256:${'a'.repeat(64)}`, pending: 0, complete: true, remaining_ms: 0 }),
      }),
    adoptCommitted: (workers: readonly ServingConfigWorker[]) => { admitted = workers; },
    snapshot: () => admitted,
    acquire: () => ({ worker: null, release: () => undefined }),
    clear: () => { events.push('admission.clear'); admitted = []; },
  };
  const workerFactory = {
    spawn: (_identity: unknown) => { events.push('worker-spawn'); return process; },
    pids: () => [],
    owns: (candidate: ConfigPublicationWorkerProcess) => candidate === process,
    subscribeExit: (listener: (candidate: ConfigPublicationWorkerProcess) => void) => {
      exitListener = listener;
      return () => { exitListener = undefined; };
    },
    subscribeUnavailable: () => () => undefined,
    disconnectAll: () => undefined,
    markCommitted: () => undefined,
    setRateLimitSession: (session: unknown) => { latestRateLimitSession = session; events.push('rate-limit-session'); },
    retireForIngressBootChange: async () => input.retireForIngressBootChange === undefined
      ? { kind: 'cleaned', exited: [], spawnedExitUnconfirmed: [], adoptedExitUnknown: [], exitUnknown: [] }
      : await input.retireForIngressBootChange(process, () => exitListener?.(process), (event) => { events.push(event); }),
    disconnectProcesses: () => undefined,
    discardConfirmedUncommitted: async () => undefined,
    shutdownAll: async () => [],
  };
  const coordinatorOptions = { admission };
  const defaultStart = async (options: typeof coordinatorOptions) => {
    const prepared = await options.admission.prepare([serving]);
    await prepared.commit();
    return { kind: 'startup_ready', serving: [serving] };
  };
  const dependencies = {
    context: { cwd: '/work', moduleDirectory: '/work', executable: '/bun', entry: '/work/worker.ts', pid: 42, accessLogDbPath: '/work/access.db' },
    clock: { now: () => 1 },
    readOptions: () => ({ configDbPath: '/work/config.db', configDbLockPath: '/work/config.lock', workerCount: 1, host: '127.0.0.1', port: 8088, managementHost: '127.0.0.1', managementPort: 8089, masterControlPort: 3011, ingressControlPort: 3010, ingressInstanceLockPath: '/work/ingress.lock', startupApplyTimeoutMs: 100, drainTimeoutMs: 100 }),
    acquireInstanceLock: async () => ({ release: async () => undefined }),
    migrateAccessDatabase: async () => undefined,
    createPluginPathResolver: () => ({}),
    buildPluginCatalog: async () => ({ hash: HASH, toCompileOptions: () => ({ pluginSchemas: new Map(), availablePlugins: new Set(), pluginCatalogHash: HASH }) }),
    resolveAuthToken: () => undefined,
    openRepository: async () => repository,
    openPluginState: async () => runtimePluginState(),
    createAdmission: () => admission,
    resolveWorkerLaunch: () => ({ source: 'source', executable: '/bun', args: [] }),
    createWorkerFactory: () => workerFactory,
    createMasterGeneration: () => '10000000-0000-4000-8000-000000000001',
    createCoordinator: (options: typeof coordinatorOptions) => {
      composedAdmission = options.admission;
      return ({
      recoverAndPublish: async () => input.recoverAndPublish?.(options) ?? null,
      startCurrent: async () => {
        events.push('startCurrent');
        return input.startCurrent?.(options, serving) ?? defaultStart(options);
      },
      publish: async () => input.publish?.() ?? ({ kind: 'converged', http_status: 200, operation: {} as never, serving: [serving] }),
      });
    },
    createManagementListener: () => ({ port: 8089, start: () => undefined, stop: async () => undefined }),
    createControllerClaim: () => ({ consume<Result>(claim: () => Result): Result { return claim(); } }),
    deriveTransportSecret: () => Buffer.alloc(32, 9).toString('base64url'),
    ...(input.withIngress ? {
      createIngressController: (options: { onRecovered?: (event: unknown) => Promise<unknown>; onNewBootAccepted?: (event: unknown) => void }) => {
        ingressOptions = options;
        return {
          controlPort: 3010, publicPort: 8088,
          authenticatedRateLimitSession: (token?: number) => input.rateLimitSession?.(token) ?? ({ supervisionPort: 3010, expectedIngress: {
            process_instance_id: '70000000-0000-4000-8000-000000000001',
            boot_nonce: '70000000-0000-4000-8000-000000000002',
          } }),
          connect: async () => undefined, stop: async () => undefined,
          disconnect: async () => undefined, shutdownDataPlane: async () => undefined,
          queryRuntimeState: async () => ({version: publishedVersion}),
          publishRuntimeState: async (state: {version: number}) => { publishedVersion = state.version; },
          trustedActiveAdmission: () => null,
          trustedAdmissionRegistryIfFresh: () => ({ active: null, prepared: preparedAdmission, retired: [] }), hasTrustedActiveAdmission: () => false,
          trustedActiveAdmissionIfFresh: () => null,
          isMutationReady: () => true,
          subscribeEligibilityChange: () => () => undefined,
          prepare: async (workers: readonly ServingConfigWorker[], signal?: AbortSignal) => {
            events.push('ingress-prepare');
            const prepared = await input.remotePrepare?.(workers, signal) ?? { commit: async () => undefined, abort: async () => undefined };
            preparedAdmission = {admission_sequence:1};
            return prepared;
          },
          status: async () => ({ state: 'attached', registry: { active: null, prepared: null, retired: [] } }),
          fenceAndStatus: async (_token?: number) => {
            events.push('fence-and-status');
            return input.fenceAndStatus === undefined
              ? { active: null, prepared: null, retired: [] }
              : await input.fenceAndStatus(_token);
          },
        };
      },
    } : {}),
    createRuntime: (options: any) => {
      composedCoordinator = options.coordinator;
      recoveryGate = options.ingressBootRecoveryGate;
      if (!input.realRuntime) {
        runtime = {
          start: async () => {
            if (input.primeRuntime) await options.coordinator.startCurrent(snapshot);
            runtimeReady = true;
          },
          shutdown: async () => undefined,
          reportAsynchronousFailure: () => { reports += 1; },
        };
        return runtime;
      }
      const actual = new MasterRuntime({ ...options, onFatal: () => { fatalCount += 1; } });
      runtime = {
        start: () => actual.start(),
        shutdown: () => actual.shutdown(),
        reportAsynchronousFailure: (error) => { reports += 1; actual.reportAsynchronousFailure(error as never); },
      };
      return runtime;
    },
    installSignalHandlers: (value: any) => ({ shutdown: () => value.shutdown(), remove: () => undefined }),
  } as unknown as MasterProcessDependencies;
  return {
    dependencies,
    events,
    serving,
    runtime: () => runtime,
    ingressOptions: () => ingressOptions,
    newBootEvent: (token = 1) => {
      const event = { kind: 'new_boot' as const, previous: {} as never, current: {} as never, token };
      ingressOptions?.onNewBootAccepted?.(event);
      return event;
    },
    recover: () => composedCoordinator!.recoverAndPublish(),
    coordinator: () => composedCoordinator!,
    admission: () => composedAdmission!,
    gate: () => recoveryGate!,
    latestRateLimitSession: () => latestRateLimitSession,
    counts: () => ({ fatalCount, reports, runtimeReady, admitted, recoveryReads }),
    triggerExit: () => { exitListener?.(process); },
    repository,
    workerFactory,
    admit: (workers: readonly ServingConfigWorker[]) => { admitted = workers; },
  };
}

test('samples sustained data loss and repairs only a verified empty admission within the outage budget', async () => {
  let now = 0;
  let sample: (() => void) | undefined;
  let drainQueue: (() => Promise<unknown>) | undefined;
  let clearAdmission: (() => void) | undefined;
  let active: AdmissionSet | null = null;
  let trusted = true;
  let canRecover = true;
  let safetyBlocked = false;
  let startSucceeds = false;
  let staging = false;
  const harness = recoveryDependencies({
    withIngress: true,
    realRuntime: true,
    getCurrentRecovery: () => safetyBlocked
      ? { recovery_id: 'held', state: 'stopped', final_reason_code: 'safety_outcome_unknown' } : null,
    startCurrent: async ({ admission }, serving) => {
      if (!startSucceeds) return { kind: 'startup_failed', failures: [], serving: [] };
      staging = true;
      const candidate = await admission.prepare([serving]);
      await candidate.commit();
      staging = false;
      active = {
        websocket_max_connections: null, websocket_max_message_bytes: 1024,
        master_generation: serving.process.identity.master_generation, admission_sequence: 1,
        revision: serving.revision, content_hash: serving.content_hash, plugin_catalog_hash: serving.plugin_catalog_hash,
        workers: [{ ...serving.process.identity, boot_nonce: serving.boot_nonce!, private_port: serving.private_port }],
      };
      return { kind: 'startup_ready', serving: [serving] };
    },
  });
  const { dependencies } = harness;
  const sampleAt = async (at: number) => {
    now = at;
    sample!();
    await drainQueue!();
  };
  const starts = () => harness.events.filter(event => event === 'startCurrent').length;
  const previousSecret = process.env.BUNGEE_PLUGIN_SECRETS_KEY;
  let handle: Awaited<ReturnType<typeof startMasterComposition>> | undefined;
  try {
    process.env.BUNGEE_PLUGIN_SECRETS_KEY = Buffer.alloc(32, 1).toString('base64');
    handle = await startMasterComposition({
      ...dependencies,
      runtimeHealthSampling: {
        now: () => now,
        subscribe: (_intervalMs, callback) => {
          sample = callback;
          return () => { sample = undefined; };
        },
      },
      createRuntime: options => {
        drainQueue = () => options.publicationTasks.enqueueRecovery(async () => ({ kind: 'complete' }));
        clearAdmission = () => options.admission.clear();
        return dependencies.createRuntime(options);
      },
      createIngressController: options => {
        const ingress = dependencies.createIngressController!(options);
        const registry = ingress.trustedAdmissionRegistryIfFresh.bind(ingress);
        return Object.assign(ingress, {
          trustedActiveAdmissionIfFresh: () => trusted ? active : null,
          trustedAdmissionRegistryIfFresh: () => trusted ? {
            active, prepared: staging ? registry()?.prepared ?? null : null, retired: [],
          } : null,
          isRecoveryReady: () => canRecover,
        });
      },
    });
    expect(handle.updateReadiness!()).toMatchObject({ management: true, data: false });
    expect(starts()).toBe(1);
    await sampleAt(0);
    await sampleAt(29_999);
    expect(starts()).toBe(1);
    trusted = false;
    await sampleAt(30_000);
    expect(starts()).toBe(1);
    trusted = true;
    canRecover = false;
    await sampleAt(60_000);
    expect(starts()).toBe(1);
    canRecover = true;
    safetyBlocked = true;
    await sampleAt(90_000);
    expect(starts()).toBe(1);
    safetyBlocked = false;
    await sampleAt(120_000);
    await sampleAt(149_999);
    expect(starts()).toBe(2);
    await sampleAt(150_000);
    await sampleAt(180_000);
    expect(starts()).toBe(3);

    startSucceeds = true;
    await harness.coordinator().startCurrent(harness.repository.getSnapshot());
    await sampleAt(181_000);
    expect(handle.updateReadiness!()).toMatchObject({ management: true, data: true });
    active = null;
    clearAdmission!();
    await sampleAt(182_000);
    await sampleAt(211_999);
    expect(starts()).toBe(4);
    await sampleAt(212_000);
    expect(starts()).toBe(5);
    expect(handle.updateReadiness!()).toMatchObject({ management: true, data: true });
    await handle.shutdown();
    expect(sample).toBeUndefined();
  } finally {
    await handle?.shutdown();
    handle?.removeSignalHandlers();
    if (previousSecret === undefined) delete process.env.BUNGEE_PLUGIN_SECRETS_KEY;
    else process.env.BUNGEE_PLUGIN_SECRETS_KEY = previousSecret;
  }
});

test.each(['evidence', 'rebuild exception', 'rebuild outcome', 'creation permit', 'capacity write', 'settlement write', 'admission unknown'] as const)(
  'dispatches a fatal data repair from %s after releasing the queue', async (stage) => {
    let now = 0;
    let sample: (() => void) | undefined;
    let drainQueue: (() => Promise<unknown>) | undefined;
    let fail = false;
    let readingCreationPermit = false;
    const corruption = new ConfigRepositoryError('schema_corrupt', 'fixture configuration storage corruption');
    const harness = recoveryDependencies({
      withIngress: true,
      realRuntime: true,
      getCurrentRecovery: () => {
        if (fail && stage === 'evidence') throw corruption;
        return null;
      },
      startCurrent: async () => {
        if (!fail) return { kind: 'startup_failed', failures: [], serving: [] };
        if (stage === 'rebuild exception') throw new Error('fixture worker rebuild failed', { cause: corruption });
        return { kind: 'startup_outcome_unknown', fatal: true, code: 'startup_failure', failures: [], serving: [], pending: [],
          error: stage === 'admission unknown' ? new Error('fixture admission outcome unknown')
            : new AggregateError([corruption], 'fixture worker rebuild failed') };
      },
    });
    const debtWrite = stage === 'capacity write' || stage === 'settlement write';
    if (debtWrite) {
      const identity = harness.serving.process.identity;
      Object.assign(harness.repository, { getWorkerLaunchInventory: async () => fail
        ? [{ kind: 'launch', launch: { identity, admitted: true, exited: stage === 'capacity write' } }] : [] });
      Object.assign(harness.workerFactory, {
        reclaimExitedWorkerLaunchCapacity: async () => { throw corruption; },
        settleWorkerLaunchDebt: async () => { throw new Error('launch settlement failed', { cause: corruption }); },
      });
    }
    const { dependencies } = harness;
    const previousSecret = process.env.BUNGEE_PLUGIN_SECRETS_KEY;
    let handle: Awaited<ReturnType<typeof startMasterComposition>> | undefined;
    try {
      process.env.BUNGEE_PLUGIN_SECRETS_KEY = Buffer.alloc(32, 1).toString('base64');
      handle = await startMasterComposition({
        ...dependencies,
        runtimeHealthSampling: {
          now: () => now,
          subscribe: (_intervalMs, callback) => {
            sample = callback;
            return () => { sample = undefined; };
          },
        },
        createRuntime: options => {
          drainQueue = () => options.publicationTasks.enqueueRecovery(async () => ({ kind: 'complete' }));
          return dependencies.createRuntime(options);
        },
        createIngressController: options => Object.assign(dependencies.createIngressController!(options), {
          isRecoveryReady: () => true,
        }),
        ...(stage === 'creation permit' ? {
          openRepository: async (path, options) => ({
            ...await dependencies.openRepository(path, options),
            getWorkerLaunchInventory: async () => {
              if (readingCreationPermit) throw corruption;
              return [];
            },
          }),
          createCoordinator: options => {
            const fixture = dependencies.createCoordinator(options);
            const coordinator = new MasterConfigPublicationCoordinator(options);
            return { ...fixture, startCurrent: (...args) => {
              if (!fail) return fixture.startCurrent(...args);
              readingCreationPermit = true;
              return coordinator.startCurrent(args[0], args[1], args[2], args[3]);
            } };
          },
        } satisfies Partial<MasterProcessDependencies> : {}),
      });
      expect(handle.updateReadiness!()).toMatchObject({ management: true, data: false });
      sample!();
      fail = true;
      now = 30_000;
      sample!();
      await drainQueue!();
      expect(handle.updateReadiness!()).toMatchObject({ management: stage === 'admission unknown', data: false });
      if (stage === 'admission unknown') expect(harness.gate().isActive()).toBe(true);
      if (stage === 'creation permit') expect(readingCreationPermit).toBe(true);
      else expect(harness.events.filter(event => event === 'startCurrent')).toHaveLength(stage === 'evidence' || debtWrite ? 1 : 2);
      await handle.shutdown();
      expect(sample).toBeUndefined();
    } finally {
      await handle?.shutdown();
      handle?.removeSignalHandlers();
      if (previousSecret === undefined) delete process.env.BUNGEE_PLUGIN_SECRETS_KEY;
      else process.env.BUNGEE_PLUGIN_SECRETS_KEY = previousSecret;
    }
  },
);

test('log cleanup starts once data admission becomes ready and stops before management drains', async () => {
  const harness = recoveryDependencies({ withIngress: true, realRuntime: true });
  const { dependencies, events, serving } = harness;
  const root = await mkdtemp(join(tmpdir(), 'bungee-cleanup-readiness-'));
  const accessLogDbPath = join(root, 'access.db');
  let management: ManagementListenerOptions | undefined;
  let stats: Awaited<ReturnType<typeof createAsyncMasterStats>> | undefined;
  let active: AdmissionSet | null = null;
  const samples: Array<() => void> = [];
  const nativeInterval = globalThis.setInterval;
  const interval = spyOn(globalThis, 'setInterval').mockImplementation(new Proxy(nativeInterval, {
    apply(target, thisArg, args) {
      if (args[1] === 5_000) samples.push(args[0]);
      return Reflect.apply(target, thisArg, args);
    },
  }));
  let handle: Awaited<ReturnType<typeof startMasterComposition>> | undefined;
  const previousSecret = process.env.BUNGEE_PLUGIN_SECRETS_KEY;
  try {
    process.env.BUNGEE_PLUGIN_SECRETS_KEY = Buffer.alloc(32, 1).toString('base64');
    handle = await startMasterComposition({
      ...dependencies,
      context: { ...dependencies.context, accessLogDbPath },
      migrateAccessDatabase: migrateAccessDatabaseAsync,
      createIngressController: options => Object.assign(dependencies.createIngressController!(options), {
        trustedActiveAdmissionIfFresh: () => active,
      }),
      createManagementListener: options => {
        const listener = dependencies.createManagementListener(options);
        if (options.profile !== 'management') return listener;
        management = options;
        return {
          ...listener,
          ready: () => { events.push('management.ready'); },
          stop: async () => { events.push('management.drain'); },
        };
      },
      createMasterStats: async path => {
        const observation = stats = await createAsyncMasterStats(path);
        return {
          ...observation,
          configureLogging: config => { events.push('cleanup.configure'); observation.configureLogging?.(config); },
          startCleanup: () => { events.push('cleanup.start'); return observation.startCleanup?.(); },
          stopCleanup: () => { events.push('cleanup.stop'); observation.stopCleanup?.(); },
          close: async () => { await observation.close(); events.push('stats.close'); },
        };
      },
      acquireInstanceLock: async () => ({ release: async () => { events.push('lock.release'); } }),
    });
    expect(handle.updateReadiness?.()).toMatchObject({ management: true, data: false });
    expect(events).toContain('cleanup.configure');
    expect(events).not.toContain('cleanup.start');
    const status = () => handleManagementRequest(new Request('http://localhost/api/logs/cleanup/config'), management!);
    const cleanup = () => handleManagementRequest(new Request('http://localhost/api/logs/cleanup', {
      method: 'POST', headers: { origin: 'http://localhost' },
    }), management!);
    expect(await (await status()).json()).toMatchObject({ isActive: false });
    expect((await cleanup()).status).toBe(503);
    const database = new Database(accessLogDbPath, { readonly: true });
    try { expect(database.query('SELECT cutoff FROM request_log_retention').get()).toEqual({ cutoff: 0 }); }
    finally { database.close(true); }

    active = {
      websocket_max_connections: null, websocket_max_message_bytes: 1024,
      master_generation: serving.process.identity.master_generation, admission_sequence: 1,
      revision: serving.revision, content_hash: serving.content_hash, plugin_catalog_hash: serving.plugin_catalog_hash,
      workers: [{ ...serving.process.identity, boot_nonce: serving.boot_nonce!, private_port: serving.private_port }],
    };
    expect(handle.updateReadiness?.()).toMatchObject({ management: true, data: true });
    for (const sample of samples) { sample(); sample(); }
    expect(events.filter(event => event === 'cleanup.start')).toHaveLength(1);
    expect(events.indexOf('management.ready')).toBeLessThan(events.indexOf('cleanup.start'));
    expect((await cleanup()).status).toBe(200);

    await handle.shutdown();
    expect(events.indexOf('cleanup.stop')).toBeLessThan(events.indexOf('management.drain'));
    expect(events.indexOf('management.drain')).toBeLessThan(events.indexOf('stats.close'));
    expect(events.indexOf('stats.close')).toBeLessThan(events.indexOf('lock.release'));
  } finally {
    if (previousSecret === undefined) delete process.env.BUNGEE_PLUGIN_SECRETS_KEY;
    else process.env.BUNGEE_PLUGIN_SECRETS_KEY = previousSecret;
    interval.mockRestore();
    await handle?.shutdown();
    await stats?.close();
    await rm(root, { recursive: true, force: true });
  }
}, 20_000);

test.each(['confirmed', 'unproven', 'failed'] as const)('bootstrap settles launch debt before publication claim with %s evidence', async (evidence) => {
  const harness = recoveryDependencies({ withIngress: true, realRuntime: true });
  let settled = false;
  const debt = { kind: 'launch', launch: { admitted: false, exited: false, cleanup_released: false, identity: {
    master_generation: '10000000-0000-4000-8000-000000000001', worker_instance_id: '20000000-0000-4000-8000-000000000099', worker_slot: 0,
  } } };
  (harness.repository as unknown as { getWorkerLaunchInventory: () => Promise<readonly unknown[]> }).getWorkerLaunchInventory = async () => {
    harness.events.push('inventory');
    return settled ? [] : [debt];
  };
  harness.repository.claimPublicationTarget = async () => {
    harness.events.push('claim-publication');
    if (!settled) throw Object.assign(new Error('durable launch debt blocks claim'), { code: 'invalid_operation' });
    return null;
  };
  let permit: (() => Promise<{ readonly allowed: boolean }>) | undefined;
  const dependencies = {
    ...harness.dependencies,
    createWorkerFactory: (options: Parameters<typeof harness.dependencies.createWorkerFactory>[0]) => ({
      ...harness.dependencies.createWorkerFactory(options),
      cleanupAuthenticatedOrphans: async () => {
        harness.events.push('orphan-cleanup');
        return { cleaned: [], exitUnknown: [], issues: [] };
      },
      settleWorkerLaunchDebt: async () => {
        harness.events.push('settle-debt');
        if (evidence === 'failed') throw new Error('settlement failed');
        settled = evidence === 'confirmed';
        return { released: [], fenced: [], unknown: [] };
      },
    }),
    createCoordinator: (options: Parameters<typeof harness.dependencies.createCoordinator>[0] & {
      ensureCreationPermitted: () => Promise<{ readonly allowed: boolean }>;
    }) => {
      permit = options.ensureCreationPermitted;
      return harness.dependencies.createCoordinator(options);
    },
  } as unknown as typeof harness.dependencies;
  const previousSecret = process.env.BUNGEE_PLUGIN_SECRETS_KEY;
  process.env.BUNGEE_PLUGIN_SECRETS_KEY = Buffer.alloc(32, 1).toString('base64');
  let handle: Awaited<ReturnType<typeof startMasterComposition>> | undefined;
  try {
    handle = await startMasterComposition(dependencies);
    const cleanup = harness.events.indexOf('orphan-cleanup');
    const settlement = harness.events.indexOf('settle-debt');
    const claim = harness.events.indexOf('claim-publication');
    expect(cleanup).toBeGreaterThanOrEqual(0);
    expect(settlement).toBeGreaterThan(cleanup);
    expect(claim).toBeGreaterThan(settlement);
    expect(harness.events.slice(settlement + 1, claim)).toContain('inventory');
    expect(harness.events.includes('startCurrent')).toBe(evidence === 'confirmed');
    expect(await permit!()).toMatchObject({ allowed: evidence === 'confirmed' });
    expect(harness.events).not.toContain('worker-spawn');
  } finally {
    await handle?.shutdown().catch(() => undefined);
    if (previousSecret === undefined) delete process.env.BUNGEE_PLUGIN_SECRETS_KEY;
    else process.env.BUNGEE_PLUGIN_SECRETS_KEY = previousSecret;
  }
});

test('creation permit refuses while a durable launch reservation is unsettled', async () => {
  const harness = recoveryDependencies({ withIngress: true });
  (harness.repository as unknown as { getWorkerLaunchInventory: () => Promise<readonly unknown[]> })
    .getWorkerLaunchInventory = async () => [{
      kind: 'reservation', allocation: { mutation_id: 'mutation-1', worker_slot: 0, attempt_no: 1 },
    }];
  let permit: (() => Promise<{ readonly allowed: boolean }>) | undefined;
  const dependencies = {
    ...harness.dependencies,
    createCoordinator: (options: { ensureCreationPermitted: () => Promise<{ readonly allowed: boolean }> }) => {
      permit = options.ensureCreationPermitted;
      return { recoverAndPublish: async () => null,
        startCurrent: async () => ({ kind: 'startup_ready' as const, serving: [] }),
        publish: async () => ({ kind: 'converged' as const, http_status: 200 as const, operation: {} as never, serving: [] }) };
    },
  } as unknown as typeof harness.dependencies;
  const previousSecret = process.env.BUNGEE_PLUGIN_SECRETS_KEY;
  process.env.BUNGEE_PLUGIN_SECRETS_KEY = Buffer.alloc(32, 1).toString('base64');
  let handle: Awaited<ReturnType<typeof startMasterComposition>> | undefined;
  try {
    handle = await startMasterComposition(dependencies);
    expect(permit).toBeDefined();
    expect(await permit!()).toMatchObject({ allowed: false });
    expect(harness.events).not.toContain('worker-spawn');
  } finally {
    await handle?.shutdown().catch(() => undefined);
    if (previousSecret === undefined) delete process.env.BUNGEE_PLUGIN_SECRETS_KEY;
    else process.env.BUNGEE_PLUGIN_SECRETS_KEY = previousSecret;
  }
});

test('creation permit blocks an admitted candidate outside the fresh serving set', async () => {
  const harness = recoveryDependencies({ withIngress: true });
  const repository = harness.repository as unknown as {
    getWorkerLaunchInventory: () => Promise<readonly unknown[]>;
  };
  repository.getWorkerLaunchInventory = async () => [{
    kind: 'launch',
    launch: { identity: {
      master_generation: '10000000-0000-4000-8000-000000000001',
      worker_instance_id: '20000000-0000-4000-8000-000000000099',
      worker_slot: 0,
    } },
  }];
  let permit: (() => Promise<{ readonly allowed: boolean }>) | undefined;
  const dependencies = {
    ...harness.dependencies,
    createCoordinator: (options: { ensureCreationPermitted: () => Promise<{ readonly allowed: boolean }> }) => {
      permit = options.ensureCreationPermitted;
      return { recoverAndPublish: async () => null,
        startCurrent: async () => ({ kind: 'startup_ready' as const, serving: [] }),
        publish: async () => ({ kind: 'converged' as const, http_status: 200 as const, operation: {} as never, serving: [] }) };
    },
  } as unknown as typeof harness.dependencies;
  const previousSecret = process.env.BUNGEE_PLUGIN_SECRETS_KEY;
  process.env.BUNGEE_PLUGIN_SECRETS_KEY = Buffer.alloc(32, 1).toString('base64');
  let handle: Awaited<ReturnType<typeof startMasterComposition>> | undefined;
  try {
    handle = await startMasterComposition(dependencies);
    expect(permit).toBeDefined();
    expect(await permit!()).toMatchObject({ allowed: false });
    expect(harness.events).not.toContain('worker-spawn');
  } finally {
    await handle?.shutdown().catch(() => undefined);
    if (previousSecret === undefined) delete process.env.BUNGEE_PLUGIN_SECRETS_KEY;
    else process.env.BUNGEE_PLUGIN_SECRETS_KEY = previousSecret;
  }
});

test.each(['retired', 'active'] as const)('creation permit still counts a reclaimed launch in the signed %s set', async (membership) => {
  const harness = recoveryDependencies({ withIngress: true });
  const workerOf = (slot: number, id: string): { master_generation: string; worker_instance_id: string; worker_slot: number } => ({
    master_generation: '10000000-0000-4000-8000-000000000001',
    worker_instance_id: id, worker_slot: slot,
  });
  const reclaimed = workerOf(0, '20000000-0000-4000-8000-000000000013');
  (harness.repository as unknown as { getWorkerLaunchInventory: () => Promise<readonly unknown[]> }).getWorkerLaunchInventory = async () => [
    { kind: 'launch', launch: { identity: reclaimed, admitted: true, exited: true, capacity_reclaimed: true } },
  ];
  const baseIngress = harness.dependencies.createIngressController!;
  let permit: (() => Promise<{ readonly allowed: boolean }>) | undefined;
  const dependencies = {
    ...harness.dependencies,
    readOptions: () => ({ ...harness.dependencies.readOptions(), workerCount: 2 }),
    createIngressController: (options: Parameters<typeof baseIngress>[0]) => {
      const ingress = baseIngress(options) as { status: () => Promise<unknown> };
      ingress.status = async () => ({ registry: {
        active: { revision: 1, content_hash: 'sha256:' + 'a'.repeat(64), workers: [
          workerOf(0, '20000000-0000-4000-8000-000000000011'), workerOf(1, '20000000-0000-4000-8000-000000000012'),
          ...(membership === 'active' ? [reclaimed] : [])] },
        prepared: null,
        retired: membership === 'retired' ? [{ revision: 1, content_hash: 'sha256:' + 'a'.repeat(64), workers: [reclaimed] }] : [],
      } });
      return ingress;
    },
    createCoordinator: (options: { ensureCreationPermitted: () => Promise<{ readonly allowed: boolean }> }) => {
      permit = options.ensureCreationPermitted;
      return { recoverAndPublish: async () => null,
        startCurrent: async () => ({ kind: 'startup_ready' as const, serving: [] }),
        publish: async () => ({ kind: 'converged' as const, http_status: 200 as const, operation: {} as never, serving: [] }) };
    },
  } as unknown as typeof harness.dependencies;
  const previousSecret = process.env.BUNGEE_PLUGIN_SECRETS_KEY;
  process.env.BUNGEE_PLUGIN_SECRETS_KEY = Buffer.alloc(32, 1).toString('base64');
  let handle: Awaited<ReturnType<typeof startMasterComposition>> | undefined;
  try {
    handle = await startMasterComposition(dependencies);
    expect(permit).toBeDefined();
    expect(await permit!()).toMatchObject({ allowed: false, error: { message: membership === 'retired'
      ? 'the previous worker cohort has not been released' : 'legal worker occupancy exceeds one cohort' } });
  } finally {
    await handle?.shutdown().catch(() => undefined);
    if (previousSecret === undefined) delete process.env.BUNGEE_PLUGIN_SECRETS_KEY;
    else process.env.BUNGEE_PLUGIN_SECRETS_KEY = previousSecret;
  }
});

test('creation permit does not exempt in-memory admission when ingress status is unavailable', async () => {
  const harness = recoveryDependencies({ withIngress: true });
  const baseIngress = harness.dependencies.createIngressController!;
  let permit: (() => Promise<{ readonly allowed: boolean }>) | undefined;
  const dependencies = {
    ...harness.dependencies,
    createIngressController: (options: Parameters<typeof baseIngress>[0]) => {
      const ingress = baseIngress(options) as { status: () => Promise<unknown> };
      ingress.status = async () => { throw new Error('ingress status is unavailable'); };
      return ingress;
    },
    createCoordinator: (options: { ensureCreationPermitted: () => Promise<{ readonly allowed: boolean }> }) => {
      permit = options.ensureCreationPermitted;
      return { recoverAndPublish: async () => null,
        startCurrent: async () => ({ kind: 'startup_ready' as const, serving: [] }),
        publish: async () => ({ kind: 'converged' as const, http_status: 200 as const, operation: {} as never, serving: [] }) };
    },
  } as unknown as typeof harness.dependencies;
  const previousSecret = process.env.BUNGEE_PLUGIN_SECRETS_KEY;
  process.env.BUNGEE_PLUGIN_SECRETS_KEY = Buffer.alloc(32, 1).toString('base64');
  let handle: Awaited<ReturnType<typeof startMasterComposition>> | undefined;
  try {
    handle = await startMasterComposition(dependencies);
    expect(permit).toBeDefined();
    expect(await permit!()).toMatchObject({ allowed: false });
  } finally {
    await handle?.shutdown().catch(() => undefined);
    if (previousSecret === undefined) delete process.env.BUNGEE_PLUGIN_SECRETS_KEY;
    else process.env.BUNGEE_PLUGIN_SECRETS_KEY = previousSecret;
  }
});

test.each(['reservation settlement', 'failed cleanup proof', 'lost reclaim response', 'startup guard proof'] as const)('creation permit re-checks durable facts and authority after %s', async (scenario) => {
  const harness = recoveryDependencies({ withIngress: true });
  const historical = { kind: 'launch', launch: { admitted: true, exited: scenario !== 'startup guard proof',
    allocation: null, cleanup_released: false, identity: {
    master_generation: '10000000-0000-4000-8000-000000000001', worker_instance_id: '20000000-0000-4000-8000-000000000099', worker_slot: 0,
  } } };
  let checking = false;
  let proofSeen = false;
  (harness.repository as unknown as { getWorkerLaunchInventory: () => Promise<readonly unknown[]> }).getWorkerLaunchInventory = async () => {
    if (!checking) return [];
    if (scenario !== 'reservation settlement') return [{ ...historical, launch: {
      ...historical.launch, exited: proofSeen || historical.launch.exited, capacity_reclaimed: proofSeen,
    } }];
    return proofSeen ? [] : [{ kind: 'reservation', allocation: { mutation_id: 'mutation-1', worker_slot: 0, attempt_no: 1 } }];
  };
  const baseIngress = harness.dependencies.createIngressController!;
  let permit: (() => Promise<{ readonly allowed: boolean }>) | undefined;
  const dependencies = {
    ...harness.dependencies,
    createIngressController: (options: Parameters<typeof baseIngress>[0]) => {
      const ingress = baseIngress(options) as { status: () => Promise<unknown> };
      ingress.status = async () => {
        if (!proofSeen || scenario === 'lost reclaim response' || scenario === 'startup guard proof') return { registry: { active: null, prepared: null, retired: [] } };
        throw new Error('ingress status was lost after debt settlement');
      };
      return ingress;
    },
    createWorkerFactory: (options: Parameters<typeof harness.dependencies.createWorkerFactory>[0]) => ({
      ...harness.dependencies.createWorkerFactory(options),
      settleWorkerLaunchDebt: async () => {
        if (scenario === 'reservation settlement' || scenario === 'startup guard proof') proofSeen = true;
        return { released: [], fenced: [], unknown: [] };
      },
      reclaimExitedWorkerLaunchCapacity: async () => {
        if (scenario === 'reservation settlement' || scenario === 'startup guard proof') return false;
        proofSeen = true;
        if (scenario === 'lost reclaim response') throw new Error('fixture lost the committed write response');
        return true;
      },
    }),
    createCoordinator: (options: { ensureCreationPermitted: () => Promise<{ readonly allowed: boolean }> }) => {
      permit = options.ensureCreationPermitted;
      return { recoverAndPublish: async () => null,
        startCurrent: async () => ({ kind: 'startup_ready' as const, serving: [] }),
        publish: async () => ({ kind: 'converged' as const, http_status: 200 as const, operation: {} as never, serving: [] }) };
    },
  } as unknown as typeof harness.dependencies;
  const previousSecret = process.env.BUNGEE_PLUGIN_SECRETS_KEY;
  process.env.BUNGEE_PLUGIN_SECRETS_KEY = Buffer.alloc(32, 1).toString('base64');
  let handle: Awaited<ReturnType<typeof startMasterComposition>> | undefined;
  try {
    handle = await startMasterComposition(dependencies);
    expect(permit).toBeDefined();
    checking = true;
    expect(await permit!()).toMatchObject(scenario === 'lost reclaim response' || scenario === 'startup guard proof' ? { allowed: true }
      : { allowed: false, error: { message: 'trusted ingress registry is unavailable for worker creation' } });
    expect(proofSeen).toBeTrue();
  } finally {
    await handle?.shutdown().catch(() => undefined);
    if (previousSecret === undefined) delete process.env.BUNGEE_PLUGIN_SECRETS_KEY;
    else process.env.BUNGEE_PLUGIN_SECRETS_KEY = previousSecret;
  }
});

test('creation permit refuses without a trusted ingress registry even with empty inventory', async () => {
  const harness = recoveryDependencies({ withIngress: false });
  let permit: (() => Promise<{ readonly allowed: boolean }>) | undefined;
  const dependencies = {
    ...harness.dependencies,
    createCoordinator: (options: { ensureCreationPermitted: () => Promise<{ readonly allowed: boolean }> }) => {
      permit = options.ensureCreationPermitted;
      return { recoverAndPublish: async () => null,
        startCurrent: async () => ({ kind: 'startup_ready' as const, serving: [] }),
        publish: async () => ({ kind: 'converged' as const, http_status: 200 as const, operation: {} as never, serving: [] }) };
    },
  } as unknown as typeof harness.dependencies;
  const handle = await startMasterComposition(dependencies);
  try {
    expect(permit).toBeDefined();
    expect(await permit!()).toMatchObject({ allowed: false });
  } finally {
    await handle.shutdown().catch(() => undefined);
  }
});

test('does not recover before the active snapshot is durably remembered after a transient pre-read failure', async () => {
  const active = { snapshot: recoverySnapshot(), operation: { mutation_id: 'mutation-1' } };
  const initialClaim = deferred<void>();
  let claims = 0;
  const harness = recoveryDependencies({
    withIngress: true,
    getActivePublication: () => active,
    recoverAndPublish: async (options) => {
      harness.events.push('base-recover');
      await harness.workerFactory.spawn(harness.serving.process.identity);
      const prepared = await options.admission.prepare([harness.serving]);
      await prepared.commit();
      return { kind: 'converged', http_status: 200, operation: {} as never, serving: [harness.serving] };
    },
  });
  harness.repository.claimPublicationTarget = async () => {
    claims += 1;
    if (claims === 1) initialClaim.resolve();
    if (claims === 2) throw Object.assign(new Error('repository read failed'), { code: 'repository_failure' });
    return claims === 3 ? active : null;
  };
  const previousSecret = process.env.BUNGEE_PLUGIN_SECRETS_KEY;
  process.env.BUNGEE_PLUGIN_SECRETS_KEY = Buffer.alloc(32, 1).toString('base64');
  let handle: Awaited<ReturnType<typeof startMasterComposition>> | undefined;
  try {
    handle = await startMasterComposition(harness.dependencies);
    await initialClaim.promise;
    expect(await harness.recover()).toMatchObject({ kind: 'outcome_unknown', code: 'recovery_replacements_failed' });
    expect(harness.events).not.toContain('append');
    expect(harness.events).not.toContain('base-recover');
    await harness.recover!().catch((error) => { throw error; });
    expect(harness.events.indexOf('append')).toBeGreaterThanOrEqual(0);
    expect(harness.events.filter((event) => event === 'append')).toHaveLength(1);
    expect(harness.events.indexOf('append')).toBeLessThan(harness.events.indexOf('base-recover'));
    expect(harness.events.indexOf('append')).toBeLessThan(harness.events.indexOf('worker-spawn'));
    expect(harness.events.indexOf('append')).toBeLessThan(harness.events.indexOf('ingress-prepare'));
  } finally {
    await handle?.shutdown().catch(() => undefined);
    if (previousSecret === undefined) delete process.env.BUNGEE_PLUGIN_SECRETS_KEY;
    else process.env.BUNGEE_PLUGIN_SECRETS_KEY = previousSecret;
  }
});

test('does not revive non-durable ingress recovery work', async () => {
  let reads = 0;
  const unhandled: unknown[] = [];
  const onUnhandled = (error: unknown) => { unhandled.push(error); };
  process.on('unhandledRejection', onUnhandled);
  const harness = recoveryDependencies({
    withIngress: true,
    realRuntime: true,
    getActivePublication: () => {
      reads += 1;
      if (reads === 1) throw Object.assign(new Error('serving snapshot is corrupt'), { code: 'serving_snapshot_corrupt' });
      return null;
    },
  });
  const previousSecret = process.env.BUNGEE_PLUGIN_SECRETS_KEY;
  process.env.BUNGEE_PLUGIN_SECRETS_KEY = Buffer.alloc(32, 1).toString('base64');
  let handle: Awaited<ReturnType<typeof startMasterComposition>> | undefined;
  try {
    handle = await startMasterComposition(harness.dependencies);
    const readsBeforeRecovered = reads;
    expect(readsBeforeRecovered).toBe(0);
    await harness.ingressOptions()!.onRecovered!({ kind: 'same_boot' }).catch((error) => { throw error; });
    await handle.shutdown().catch(() => undefined);
    expect(harness.counts().reports).toBe(0);
    expect(harness.counts().fatalCount).toBe(0);
    // A same-boot notification must not start new recovery work (which would re-read the owner).
    expect(reads).toBe(readsBeforeRecovered);
    expect(unhandled).toHaveLength(0);
  } finally {
    await handle?.shutdown().catch(() => undefined);
    process.off('unhandledRejection', onUnhandled);
    if (previousSecret === undefined) delete process.env.BUNGEE_PLUGIN_SECRETS_KEY;
    else process.env.BUNGEE_PLUGIN_SECRETS_KEY = previousSecret;
  }
});

test('retires old workers before the existing supervisor repairs a new ingress boot', async () => {
  const harness = recoveryDependencies({
    withIngress: true,
    realRuntime: true,
    startCurrent: async (options, serving) => {
      const prepared = await options.admission.prepare([serving]);
      await prepared.commit();
      return { kind: 'startup_ready', serving: [serving] };
    },
    retireForIngressBootChange: async (process, broadcastExit, record) => {
      record('retire-start');
      await process.terminate('graceful');
      record('exit-broadcast');
      broadcastExit();
      record('retire-end');
      return { kind: 'cleaned', exited: [], spawnedExitUnconfirmed: [], adoptedExitUnknown: [], exitUnknown: [] };
    },
  });
  const previousSecret = process.env.BUNGEE_PLUGIN_SECRETS_KEY;
  process.env.BUNGEE_PLUGIN_SECRETS_KEY = Buffer.alloc(32, 1).toString('base64');
  let handle: Awaited<ReturnType<typeof startMasterComposition>> | undefined;
  try {
    handle = await startMasterComposition(harness.dependencies);
    const baseline = harness.events.length;
    const event = harness.newBootEvent();
    await harness.ingressOptions()!.onRecovered!(event);
    const index = (event: string): number => harness.events.indexOf(event, baseline);
    for (let attempt = 0; attempt < 20 && index('startCurrent') < 0; attempt += 1) await Promise.resolve();
    expect(index('admission.clear')).toBe(-1);
    expect(index('rate-limit-session')).toBeGreaterThanOrEqual(0);
    expect(index('fence-and-status')).toBeGreaterThan(index('rate-limit-session'));
    expect(index('retire-start')).toBeGreaterThanOrEqual(0);
    expect(index('retire-start')).toBeGreaterThan(index('fence-and-status'));
    expect(index('terminate')).toBeGreaterThan(index('retire-start'));
    expect(index('exit-broadcast')).toBeGreaterThan(index('terminate'));
    expect(index('retire-end')).toBeGreaterThan(index('exit-broadcast'));
    expect(index('startCurrent')).toBeGreaterThan(index('retire-end'));
  } finally {
    await handle?.shutdown().catch(() => undefined);
    if (previousSecret === undefined) delete process.env.BUNGEE_PLUGIN_SECRETS_KEY;
    else process.env.BUNGEE_PLUGIN_SECRETS_KEY = previousSecret;
  }
});

test('same-boot recovery only wakes the recovery runner', async () => {
  const harness = recoveryDependencies({ withIngress: true, realRuntime: true });
  const previousSecret = process.env.BUNGEE_PLUGIN_SECRETS_KEY;
  process.env.BUNGEE_PLUGIN_SECRETS_KEY = Buffer.alloc(32, 1).toString('base64');
  let handle: Awaited<ReturnType<typeof startMasterComposition>> | undefined;
  try {
    handle = await startMasterComposition(harness.dependencies);
    const baseline = harness.events.length;
    const recoveryReadsBefore = harness.counts().recoveryReads;
    const onRecovered = harness.ingressOptions()!.onRecovered as (event: { kind: 'same_boot' }) => Promise<unknown>;
    await onRecovered({ kind: 'same_boot' });
    const after = harness.events.slice(baseline);
    expect(harness.counts().recoveryReads).toBe(recoveryReadsBefore + 1);
    expect(after).not.toContain('rate-limit-session');
    expect(after).not.toContain('fence-and-status');
    expect(after).not.toContain('retire-start');
    expect(after).not.toContain('startCurrent');
  } finally {
    await handle?.shutdown().catch(() => undefined);
    if (previousSecret === undefined) delete process.env.BUNGEE_PLUGIN_SECRETS_KEY;
    else process.env.BUNGEE_PLUGIN_SECRETS_KEY = previousSecret;
  }
});

test.each(['cleanup_debt', 'retryable'] as const)(
  'new-boot %s never starts a replacement before cleanup succeeds',
  async (kind) => {
    let cleanupCalls = 0;
    const harness = recoveryDependencies({
      withIngress: true,
      realRuntime: true,
      retireForIngressBootChange: async (_process, _broadcastExit, record) => {
        cleanupCalls += 1;
        record('retire-finished');
        if (cleanupCalls > 1) {
          return { kind: 'cleaned', exited: [], spawnedExitUnconfirmed: [], adoptedExitUnknown: [], exitUnknown: [] };
        }
        return kind === 'cleanup_debt'
          ? { kind, exited: [], spawnedExitUnconfirmed: [], adoptedExitUnknown: [], exitUnknown: [] }
          : { kind, code: 'registry_unavailable', exited: [], spawnedExitUnconfirmed: [], adoptedExitUnknown: [], exitUnknown: [] };
      },
    });
    const previousSecret = process.env.BUNGEE_PLUGIN_SECRETS_KEY;
    process.env.BUNGEE_PLUGIN_SECRETS_KEY = Buffer.alloc(32, 1).toString('base64');
    let handle: Awaited<ReturnType<typeof startMasterComposition>> | undefined;
    try {
      handle = await startMasterComposition(harness.dependencies);
      const baseline = harness.events.length;
      harness.triggerExit();
      const event = harness.newBootEvent();
      await expect(harness.ingressOptions()!.onRecovered!(event)).resolves.toBe('retryable');
      const after = harness.events.slice(baseline);
      expect(after).toContain('retire-finished');
      expect(after).not.toContain('startCurrent');
      expect(after).not.toContain('worker-spawn');
      expect(harness.gate().isActive()).toBe(true);
      await expect(harness.ingressOptions()!.onRecovered!(event)).resolves.toBe('complete');
      expect(cleanupCalls).toBe(2);
      expect(harness.gate().isActive()).toBe(false);
    } finally {
      await handle?.shutdown().catch(() => undefined);
      if (previousSecret === undefined) delete process.env.BUNGEE_PLUGIN_SECRETS_KEY;
      else process.env.BUNGEE_PLUGIN_SECRETS_KEY = previousSecret;
    }
  },
);

test('new-boot gate aborts an in-flight admission before cleanup and retries repair afterwards', async () => {
  let release!: () => void;
  const blocker = new Promise<void>((resolve) => { release = resolve; });
  let starts = 0;
  let preparedReady = false;
  const harness = recoveryDependencies({
    withIngress: true,
    realRuntime: true,
    startCurrent: async (options, serving) => {
      starts += 1;
      try {
        const prepared = await options.admission.prepare([serving]);
        if (starts === 2) {
          preparedReady = true;
          await blocker;
        }
        await prepared.commit();
        harness.events.push(`admission-commit-${starts}`);
      } catch (error) {
        harness.events.push(`admission-abort-${starts}`);
        throw error;
      }
      return { kind: 'startup_ready', serving: [serving] };
    },
    retireForIngressBootChange: async (_process, _broadcastExit, record) => {
      record('retire-finished');
      return { kind: 'cleaned', exited: [], spawnedExitUnconfirmed: [], adoptedExitUnknown: [], exitUnknown: [] };
    },
  });
  const previousSecret = process.env.BUNGEE_PLUGIN_SECRETS_KEY;
  process.env.BUNGEE_PLUGIN_SECRETS_KEY = Buffer.alloc(32, 1).toString('base64');
  let handle: Awaited<ReturnType<typeof startMasterComposition>> | undefined;
  try {
    handle = await startMasterComposition(harness.dependencies);
    harness.triggerExit();
    for (let attempt = 0; attempt < 20 && !preparedReady; attempt += 1) await Promise.resolve();
    expect(starts).toBe(2);
    const event = harness.newBootEvent();
    const bootRecovery = harness.ingressOptions()!.onRecovered!(event);
    release();
    await bootRecovery;
    const events = harness.events;
    expect(events).toContain('admission-commit-1');
    expect(events).toContain('admission-abort-2');
    expect(events.indexOf('admission-abort-2')).toBeLessThan(events.indexOf('retire-finished'));
    for (let attempt = 0; attempt < 200 && !events.includes('admission-commit-3'); attempt += 1) await Promise.resolve();
    expect(events.indexOf('admission-commit-3')).toBeGreaterThan(events.indexOf('retire-finished'));
  } finally {
    release();
    await handle?.shutdown().catch(() => undefined);
    if (previousSecret === undefined) delete process.env.BUNGEE_PLUGIN_SECRETS_KEY;
    else process.env.BUNGEE_PLUGIN_SECRETS_KEY = previousSecret;
  }
});

test('a queued new-boot task does not discard a new admission after recovery stops', async () => {
  const initialClaim = deferred<void>();
  const active = { snapshot: recoverySnapshot(), operation: { mutation_id: 'mutation-1' } };
  let claimActive = false;
  let release!: () => void;
  const blocker = new Promise<void>((resolve) => { release = resolve; });
  let observeEntry!: () => void;
  const entered = new Promise<void>(resolve => { observeEntry = resolve; });
  let entryTimeout: ReturnType<typeof setTimeout> | undefined;
  const harness = recoveryDependencies({
    withIngress: true,
    primeRuntime: true,
    getActivePublication: () => active,
    recoverAndPublish: async () => {
      observeEntry();
      await blocker;
      return null;
    },
  });
  harness.repository.claimPublicationTarget = async () => { initialClaim.resolve(); return claimActive ? active : null; };
  const previousSecret = process.env.BUNGEE_PLUGIN_SECRETS_KEY;
  process.env.BUNGEE_PLUGIN_SECRETS_KEY = Buffer.alloc(32, 1).toString('base64');
  let handle: Awaited<ReturnType<typeof startMasterComposition>> | undefined;
  try {
    handle = await startMasterComposition(harness.dependencies);
    await initialClaim.promise;
    claimActive = true;
    const firstRecovery = harness.recover!();
    // Observe the actual recovery entry, not an implementation-dependent number
    // of microtasks before it. A missing entry must still fail within a bound.
    await Promise.race([entered, new Promise<never>((_resolve, reject) => {
      entryTimeout = setTimeout(() => reject(new Error('recovery did not enter')), 1_000);
    })]);
    clearTimeout(entryTimeout!);
    const event = harness.newBootEvent();
    const queuedBoot = harness.ingressOptions()!.onRecovered!(event);
    harness.admit([harness.serving]);
    const shutdown = handle.shutdown();
    release();
    await firstRecovery;
    await queuedBoot;
    await shutdown;
    expect(harness.events).not.toContain('admission.clear');
    expect(harness.counts().admitted).toEqual([harness.serving]);
  } finally {
    if (entryTimeout !== undefined) clearTimeout(entryTimeout);
    release();
    await handle?.shutdown().catch(() => undefined);
    if (previousSecret === undefined) delete process.env.BUNGEE_PLUGIN_SECRETS_KEY;
    else process.env.BUNGEE_PLUGIN_SECRETS_KEY = previousSecret;
  }
});

test('stops reconciliation without ingress and never revives repository work after shutdown', async () => {
  const publicationPreparing = deferred<void>();
  const finishPreparation = deferred<void>();
  let preparations = 0;
  let claims = 0;
  let activeReads = 0;
  let appends = 0;
  let starts = 0;
  let spawns = 0;
  const timers = new Map<number, () => void>();
  let nextTimer = 1;
  const configurationRecoveryScheduler = {
    schedule(_delayMs: number, callback: () => void) {
      const id = nextTimer++;
      timers.set(id, callback);
      return { cancel: () => { timers.delete(id); } };
    },
  };
  const harness = recoveryDependencies({
    realRuntime: true,
    getActivePublication: () => { activeReads += 1; return null; },
    startCurrent: async () => {
      starts += 1;
      if (starts === 1) return { kind: 'startup_failed', failures: [], serving: [] };
      spawns += 1;
      return { kind: 'startup_failed', failures: [], serving: [] };
    },
  });
  Object.assign(harness.repository, {
    async applyPendingRequestLogsDefault() {
      preparations += 1;
      if (preparations === 1) return;
      publicationPreparing.resolve();
      await finishPreparation.promise;
    },
  });
  harness.repository.claimPublicationTarget = async () => { claims += 1; return null; };
  harness.repository.appendServingSnapshot = async () => { appends += 1; };
  harness.workerFactory.spawn = () => { spawns += 1; return harness.serving.process; };
  let handle: Awaited<ReturnType<typeof startMasterComposition>> | undefined;
  try {
    handle = await startMasterComposition({ ...harness.dependencies, configurationRecoveryScheduler });
    await publicationPreparing.promise;
    expect(timers.size).toBe(0);
    expect(claims).toBe(1);
    const before = { claims, activeReads, appends, starts, spawns };
    const shuttingDown = handle.shutdown();
    finishPreparation.resolve();
    await shuttingDown;
    expect({ claims, activeReads, appends, starts, spawns }).toEqual(before);
  } finally {
    finishPreparation.resolve();
    for (const callback of timers.values()) callback();
    await handle?.shutdown().catch(() => undefined);
  }
});

test('ADM aborts a local handle that arrives after abort', async () => {
  const localReady = deferred<void>();
  let localAbortCalls = 0;
  const localHandle: PreparedWorkerAdmission = {
    commit: async () => undefined,
    abort: async () => { localAbortCalls += 1; },
    releaseRetiredAfterExitProof: async () => undefined, handoffStatus: async () => ({ retired_id: `sha256:${'a'.repeat(64)}`, pending: 0, complete: true, remaining_ms: 0 }),
  };
  const harness = recoveryDependencies({
    withIngress: true,
    localPrepare: async () => { await localReady.promise; return localHandle; },
  });
  const previousSecret = process.env.BUNGEE_PLUGIN_SECRETS_KEY;
  process.env.BUNGEE_PLUGIN_SECRETS_KEY = Buffer.alloc(32, 1).toString('base64');
  let handle: Awaited<ReturnType<typeof startMasterComposition>> | undefined;
  try {
    handle = await startMasterComposition(harness.dependencies);
    const controller = new AbortController();
    const prepared = harness.admission().prepare([harness.serving], controller.signal) as Promise<PreparedWorkerAdmission> & {
      abort(): Promise<void>;
    };
    controller.abort('cancelled');
    localReady.resolve(undefined);
    await prepared.abort();
    expect(localAbortCalls).toBe(1);
  } finally {
    await handle?.shutdown().catch(() => undefined);
    if (previousSecret === undefined) delete process.env.BUNGEE_PLUGIN_SECRETS_KEY;
    else process.env.BUNGEE_PLUGIN_SECRETS_KEY = previousSecret;
  }
});

test('ADM aborts a remote handle that arrives late exactly once', async () => {
  const remoteReady = deferred<void>();
  let remoteStarted = false;
  let localAbortCalls = 0;
  let remoteAbortCalls = 0;
  const harness = recoveryDependencies({
    withIngress: true,
    localPrepare: async () => ({
      commit: async () => undefined,
      abort: async () => { localAbortCalls += 1; },
      releaseRetiredAfterExitProof: async () => undefined, handoffStatus: async () => ({ retired_id: `sha256:${'a'.repeat(64)}`, pending: 0, complete: true, remaining_ms: 0 }),
    }),
    remotePrepare: async () => {
      remoteStarted = true;
      await remoteReady.promise;
      return {
        commit: async () => undefined,
        abort: async () => { remoteAbortCalls += 1; },
        releaseRetiredAfterExitProof: async () => undefined, handoffStatus: async () => ({ retired_id: `sha256:${'a'.repeat(64)}`, pending: 0, complete: true, remaining_ms: 0 }),
      };
    },
  });
  const previousSecret = process.env.BUNGEE_PLUGIN_SECRETS_KEY;
  process.env.BUNGEE_PLUGIN_SECRETS_KEY = Buffer.alloc(32, 1).toString('base64');
  let handle: Awaited<ReturnType<typeof startMasterComposition>> | undefined;
  try {
    handle = await startMasterComposition(harness.dependencies);
    const controller = new AbortController();
    const prepared = harness.admission().prepare([harness.serving], controller.signal) as Promise<PreparedWorkerAdmission> & {
      abort(): Promise<void>;
    };
    for (let attempt = 0; attempt < 20 && !remoteStarted; attempt += 1) await Promise.resolve();
    expect(remoteStarted).toBeTrue();
    controller.abort('cancelled');
    for (let attempt = 0; attempt < 20 && localAbortCalls === 0; attempt += 1) await Promise.resolve();
    expect(localAbortCalls).toBe(1);
    remoteReady.resolve(undefined);
    await prepared.abort();
    expect(remoteAbortCalls).toBe(1);
    expect(localAbortCalls).toBe(1);
  } finally {
    await handle?.shutdown().catch(() => undefined);
    if (previousSecret === undefined) delete process.env.BUNGEE_PLUGIN_SECRETS_KEY;
    else process.env.BUNGEE_PLUGIN_SECRETS_KEY = previousSecret;
  }
});

test('ADM aborts local immediately when remote prepare never resolves', async () => {
  const remoteReady = deferred<void>();
  let remoteStarted = false;
  let localAbortCalls = 0;
  const harness = recoveryDependencies({
    withIngress: true,
    localPrepare: async () => ({
      commit: async () => undefined,
      abort: async () => { localAbortCalls += 1; },
      releaseRetiredAfterExitProof: async () => undefined, handoffStatus: async () => ({ retired_id: `sha256:${'a'.repeat(64)}`, pending: 0, complete: true, remaining_ms: 0 }),
    }),
    remotePrepare: async () => {
      remoteStarted = true;
      await remoteReady.promise;
      return { commit: async () => undefined, abort: async () => undefined, releaseRetiredAfterExitProof: async () => undefined, handoffStatus: async () => ({ retired_id: `sha256:${'a'.repeat(64)}`, pending: 0, complete: true, remaining_ms: 0 }) };
    },
  });
  const previousSecret = process.env.BUNGEE_PLUGIN_SECRETS_KEY;
  process.env.BUNGEE_PLUGIN_SECRETS_KEY = Buffer.alloc(32, 1).toString('base64');
  let handle: Awaited<ReturnType<typeof startMasterComposition>> | undefined;
  try {
    handle = await startMasterComposition(harness.dependencies);
    const prepared = harness.admission().prepare([harness.serving]);
    for (let attempt = 0; attempt < 20 && !remoteStarted; attempt += 1) await Promise.resolve();
    expect(remoteStarted).toBeTrue();
    harness.gate().activate();
    for (let attempt = 0; attempt < 20 && localAbortCalls === 0; attempt += 1) await Promise.resolve();
    expect(localAbortCalls).toBe(1);
    remoteReady.resolve(undefined);
    await expect(prepared).rejects.toThrow();
  } finally {
    remoteReady.resolve(undefined);
    await handle?.shutdown().catch(() => undefined);
    if (previousSecret === undefined) delete process.env.BUNGEE_PLUGIN_SECRETS_KEY;
    else process.env.BUNGEE_PLUGIN_SECRETS_KEY = previousSecret;
  }
});

test('ADM rescans a late remote handle while local abort is still pending', async () => {
  const remoteReady = deferred<void>();
  const localAbortReady = deferred<void>();
  let localAbortCalls = 0;
  let remoteAbortCalls = 0;
  const harness = recoveryDependencies({
    withIngress: true,
    localPrepare: async () => ({
      commit: async () => undefined,
      abort: async () => { localAbortCalls += 1; await localAbortReady.promise; },
      releaseRetiredAfterExitProof: async () => undefined, handoffStatus: async () => ({ retired_id: `sha256:${'a'.repeat(64)}`, pending: 0, complete: true, remaining_ms: 0 }),
    }),
    remotePrepare: async () => {
      await remoteReady.promise;
      return {
        commit: async () => undefined,
        abort: async () => { remoteAbortCalls += 1; },
        releaseRetiredAfterExitProof: async () => undefined, handoffStatus: async () => ({ retired_id: `sha256:${'a'.repeat(64)}`, pending: 0, complete: true, remaining_ms: 0 }),
      };
    },
  });
  const previousSecret = process.env.BUNGEE_PLUGIN_SECRETS_KEY;
  process.env.BUNGEE_PLUGIN_SECRETS_KEY = Buffer.alloc(32, 1).toString('base64');
  let handle: Awaited<ReturnType<typeof startMasterComposition>> | undefined;
  try {
    handle = await startMasterComposition(harness.dependencies);
    const controller = new AbortController();
    const prepared = harness.admission().prepare([harness.serving], controller.signal) as Promise<PreparedWorkerAdmission> & { abort(): Promise<void> };
    for (let attempt = 0; attempt < 20 && !harness.events.includes('ingress-prepare'); attempt += 1) await Promise.resolve();
    controller.abort('cancelled');
    const abort = prepared.abort();
    for (let attempt = 0; attempt < 20 && localAbortCalls === 0; attempt += 1) await Promise.resolve();
    remoteReady.resolve(undefined);
    for (let attempt = 0; attempt < 20 && remoteAbortCalls === 0; attempt += 1) await Promise.resolve();
    expect(localAbortCalls).toBe(1);
    expect(remoteAbortCalls).toBe(0);
    localAbortReady.resolve(undefined);
    await abort;
    expect(remoteAbortCalls).toBe(1);
  } finally {
    localAbortReady.resolve(undefined);
    remoteReady.resolve(undefined);
    await handle?.shutdown().catch(() => undefined);
    if (previousSecret === undefined) delete process.env.BUNGEE_PLUGIN_SECRETS_KEY;
    else process.env.BUNGEE_PLUGIN_SECRETS_KEY = previousSecret;
  }
});

test('ADM restores a rejected commit side to prepared so abort can clean it up', async () => {
  let localCommitCalls = 0;
  let localAbortCalls = 0;
  let remoteAbortCalls = 0;
  const harness = recoveryDependencies({
    withIngress: true,
    localPrepare: async () => ({
      commit: async () => { localCommitCalls += 1; throw new Error('local commit failed'); },
      abort: async () => { localAbortCalls += 1; },
      releaseRetiredAfterExitProof: async () => undefined, handoffStatus: async () => ({ retired_id: `sha256:${'a'.repeat(64)}`, pending: 0, complete: true, remaining_ms: 0 }),
    }),
    remotePrepare: async () => ({
      commit: async () => undefined,
      abort: async () => { remoteAbortCalls += 1; },
      releaseRetiredAfterExitProof: async () => undefined, handoffStatus: async () => ({ retired_id: `sha256:${'a'.repeat(64)}`, pending: 0, complete: true, remaining_ms: 0 }),
    }),
  });
  const previousSecret = process.env.BUNGEE_PLUGIN_SECRETS_KEY;
  process.env.BUNGEE_PLUGIN_SECRETS_KEY = Buffer.alloc(32, 1).toString('base64');
  let handle: Awaited<ReturnType<typeof startMasterComposition>> | undefined;
  try {
    handle = await startMasterComposition(harness.dependencies);
    const prepared = await harness.admission().prepare([harness.serving]);
    await expect(prepared.commit()).rejects.toThrow('local commit failed');
    expect(localCommitCalls).toBe(1);
    expect(localAbortCalls).toBe(1);
    expect(remoteAbortCalls).toBe(0);
  } finally {
    await handle?.shutdown().catch(() => undefined);
    if (previousSecret === undefined) delete process.env.BUNGEE_PLUGIN_SECRETS_KEY;
    else process.env.BUNGEE_PLUGIN_SECRETS_KEY = previousSecret;
  }
});

test('ADM removes the captured signal listener after automatic abort reaches terminal sides', async () => {
  let capturedSignal: AbortSignal | undefined;
  const localHandle: PreparedWorkerAdmission = {
      commit: async () => undefined,
      abort: async () => undefined,
      releaseRetiredAfterExitProof: async () => undefined, handoffStatus: async () => ({ retired_id: `sha256:${'a'.repeat(64)}`, pending: 0, complete: true, remaining_ms: 0 }),
  };
  const harness = recoveryDependencies({
    withIngress: true,
    localPrepare: async (_workers, signal) => { capturedSignal = signal; return localHandle; },
  });
  const previousSecret = process.env.BUNGEE_PLUGIN_SECRETS_KEY;
  process.env.BUNGEE_PLUGIN_SECRETS_KEY = Buffer.alloc(32, 1).toString('base64');
  let handle: Awaited<ReturnType<typeof startMasterComposition>> | undefined;
  try {
    handle = await startMasterComposition(harness.dependencies);
    const controller = new AbortController();
    const prepared = harness.admission().prepare([harness.serving], controller.signal) as Promise<PreparedWorkerAdmission>;
    await prepared;
    let removeCalls = 0;
    const originalRemove = capturedSignal!.removeEventListener.bind(capturedSignal);
    capturedSignal!.removeEventListener = ((...args: Parameters<AbortSignal['removeEventListener']>) => {
      removeCalls += 1;
      return originalRemove(...args);
    }) as AbortSignal['removeEventListener'];
    controller.abort('cancelled');
    await (prepared as Promise<PreparedWorkerAdmission> & { abort(): Promise<void> }).abort();
    expect(removeCalls).toBe(1);
  } finally {
    await handle?.shutdown().catch(() => undefined);
    if (previousSecret === undefined) delete process.env.BUNGEE_PLUGIN_SECRETS_KEY;
    else process.env.BUNGEE_PLUGIN_SECRETS_KEY = previousSecret;
  }
});

test('ADM aborts local immediately when a permanently blocked remote commit meets a new gate', async () => {
  const remoteCommitReady = deferred<void>();
  let remoteCommitStarted = false;
  let localCommitCalls = 0;
  let localAbortCalls = 0;
  let remoteAbortCalls = 0;
  const harness = recoveryDependencies({
    withIngress: true,
    localPrepare: async () => ({
      commit: async () => { localCommitCalls += 1; },
      abort: async () => { localAbortCalls += 1; },
      releaseRetiredAfterExitProof: async () => undefined, handoffStatus: async () => ({ retired_id: `sha256:${'a'.repeat(64)}`, pending: 0, complete: true, remaining_ms: 0 }),
    }),
    remotePrepare: async () => ({
      commit: async () => {
        remoteCommitStarted = true;
        await remoteCommitReady.promise;
      },
      abort: async () => { remoteAbortCalls += 1; },
      releaseRetiredAfterExitProof: async () => undefined, handoffStatus: async () => ({ retired_id: `sha256:${'a'.repeat(64)}`, pending: 0, complete: true, remaining_ms: 0 }),
    }),
  });
  const previousSecret = process.env.BUNGEE_PLUGIN_SECRETS_KEY;
  process.env.BUNGEE_PLUGIN_SECRETS_KEY = Buffer.alloc(32, 1).toString('base64');
  let handle: Awaited<ReturnType<typeof startMasterComposition>> | undefined;
  try {
    handle = await startMasterComposition(harness.dependencies);
    const prepared = await harness.admission().prepare([harness.serving]);
    const commit = prepared.commit();
    for (let attempt = 0; attempt < 20 && !remoteCommitStarted; attempt += 1) await Promise.resolve();
    expect(remoteCommitStarted).toBeTrue();
    harness.gate().activate();
    for (let attempt = 0; attempt < 20 && localAbortCalls === 0; attempt += 1) await Promise.resolve();
    expect(localAbortCalls).toBe(1);
    expect(localCommitCalls).toBe(0);
    remoteCommitReady.resolve(undefined);
    await expect(commit).rejects.toThrow();
    expect(localCommitCalls).toBe(0);
    expect(remoteAbortCalls).toBe(0);
  } finally {
    remoteCommitReady.resolve(undefined);
    await handle?.shutdown().catch(() => undefined);
    if (previousSecret === undefined) delete process.env.BUNGEE_PLUGIN_SECRETS_KEY;
    else process.env.BUNGEE_PLUGIN_SECRETS_KEY = previousSecret;
  }
});

test('ADM retries a failed abort without retaining a rejected promise', async () => {
  let abortCalls = 0;
  const harness = recoveryDependencies({
    withIngress: true,
    localPrepare: async () => ({
      commit: async () => undefined,
      abort: async () => {
        abortCalls += 1;
        if (abortCalls === 1) throw new Error('abort failed');
      },
      releaseRetiredAfterExitProof: async () => undefined, handoffStatus: async () => ({ retired_id: `sha256:${'a'.repeat(64)}`, pending: 0, complete: true, remaining_ms: 0 }),
    }),
  });
  const previousSecret = process.env.BUNGEE_PLUGIN_SECRETS_KEY;
  process.env.BUNGEE_PLUGIN_SECRETS_KEY = Buffer.alloc(32, 1).toString('base64');
  let handle: Awaited<ReturnType<typeof startMasterComposition>> | undefined;
  try {
    handle = await startMasterComposition(harness.dependencies);
    const prepared = await harness.admission().prepare([harness.serving]);
    await expect(prepared.abort()).rejects.toBeInstanceOf(AggregateError);
    await prepared.abort();
    expect(abortCalls).toBe(2);
  } finally {
    await handle?.shutdown().catch(() => undefined);
    if (previousSecret === undefined) delete process.env.BUNGEE_PLUGIN_SECRETS_KEY;
    else process.env.BUNGEE_PLUGIN_SECRETS_KEY = previousSecret;
  }
});

test.each([
  ['admission_not_committed', 1],
  ['stale_boot', 0],
  ['outcome_unknown', 0],
  ['provider_failure', 0],
] as const)('ADM classifies hostile remote commit %s conservatively', async (code, remoteAbortExpected) => {
  const remoteError = Object.assign(new Error(`remote ${code}`), { code });
  let localAbortCalls = 0;
  let remoteAbortCalls = 0;
  const harness = recoveryDependencies({
    withIngress: true,
    localPrepare: async () => ({
      commit: async () => undefined,
      abort: async () => { localAbortCalls += 1; },
      releaseRetiredAfterExitProof: async () => undefined, handoffStatus: async () => ({ retired_id: `sha256:${'a'.repeat(64)}`, pending: 0, complete: true, remaining_ms: 0 }),
    }),
    remotePrepare: async () => ({
      commit: async () => { throw remoteError; },
      abort: async () => { remoteAbortCalls += 1; },
      releaseRetiredAfterExitProof: async () => undefined, handoffStatus: async () => ({ retired_id: `sha256:${'a'.repeat(64)}`, pending: 0, complete: true, remaining_ms: 0 }),
    }),
  });
  const previousSecret = process.env.BUNGEE_PLUGIN_SECRETS_KEY;
  process.env.BUNGEE_PLUGIN_SECRETS_KEY = Buffer.alloc(32, 1).toString('base64');
  let handle: Awaited<ReturnType<typeof startMasterComposition>> | undefined;
  try {
    handle = await startMasterComposition(harness.dependencies);
    const prepared = await harness.admission().prepare([harness.serving]);
    let failure: unknown;
    await prepared.commit().catch((error: unknown) => { failure = error; });
    expect(failure).toBe(remoteError);
    expect(localAbortCalls).toBe(1);
    expect(remoteAbortCalls).toBe(remoteAbortExpected);
  } finally {
    await handle?.shutdown().catch(() => undefined);
    if (previousSecret === undefined) delete process.env.BUNGEE_PLUGIN_SECRETS_KEY;
    else process.env.BUNGEE_PLUGIN_SECRETS_KEY = previousSecret;
  }
});

test('GATE ignores stale release and cannot be reactivated after cancel', async () => {
  const harness = recoveryDependencies({ withIngress: true });
  const previousSecret = process.env.BUNGEE_PLUGIN_SECRETS_KEY;
  process.env.BUNGEE_PLUGIN_SECRETS_KEY = Buffer.alloc(32, 1).toString('base64');
  let handle: Awaited<ReturnType<typeof startMasterComposition>> | undefined;
  try {
    handle = await startMasterComposition(harness.dependencies);
    const first = harness.gate().activate();
    const second = harness.gate().activate();
    harness.gate().release(first);
    expect(harness.gate().isActive()).toBeTrue();
    harness.gate().release(second);
    expect(harness.gate().isActive()).toBeFalse();
    harness.gate().cancel();
    harness.gate().activate();
    expect(harness.gate().isActive()).toBeFalse();
    harness.gate().release(second);
    expect(harness.gate().isActive()).toBeFalse();
  } finally {
    await handle?.shutdown().catch(() => undefined);
    if (previousSecret === undefined) delete process.env.BUNGEE_PLUGIN_SECRETS_KEY;
    else process.env.BUNGEE_PLUGIN_SECRETS_KEY = previousSecret;
  }
});

test('GATE bounds superseded recovery tokens across continuous boots', async () => {
  const firstRecoveryReady = deferred<void>();
  let firstRecoveryStarted = false;
  const harness = recoveryDependencies({
    withIngress: true,
    fenceAndStatus: async (token) => {
      if (token === 1) {
        firstRecoveryStarted = true;
        await firstRecoveryReady.promise;
      }
      return { active: null, prepared: null, retired: [] };
    },
  });
  const previousSecret = process.env.BUNGEE_PLUGIN_SECRETS_KEY;
  process.env.BUNGEE_PLUGIN_SECRETS_KEY = Buffer.alloc(32, 1).toString('base64');
  let handle: Awaited<ReturnType<typeof startMasterComposition>> | undefined;
  try {
    handle = await startMasterComposition(harness.dependencies);
    const first = harness.newBootEvent(1);
    const firstRecovery = harness.ingressOptions()!.onRecovered!(first);
    for (let attempt = 0; attempt < 20 && !firstRecoveryStarted; attempt += 1) await Promise.resolve();
    expect(firstRecoveryStarted).toBeTrue();
    for (let token = 2; token <= 64; token += 1) harness.newBootEvent(token);
    const latest = harness.newBootEvent(65);
    firstRecoveryReady.resolve(undefined);
    await firstRecovery;
    await expect(harness.ingressOptions()!.onRecovered!(latest)).resolves.toBe('complete');
  } finally {
    firstRecoveryReady.resolve(undefined);
    await handle?.shutdown().catch(() => undefined);
    if (previousSecret === undefined) delete process.env.BUNGEE_PLUGIN_SECRETS_KEY;
    else process.env.BUNGEE_PLUGIN_SECRETS_KEY = previousSecret;
  }
});

test('GATE publishes the latest rate-limit session before its recovery callback completes', async () => {
  const callbackReady = deferred<void>();
  let callbackStarted = false;
  const harness = recoveryDependencies({
    withIngress: true,
    rateLimitSession: (token) => ({ supervisionPort: 3010, expectedIngress: {
      process_instance_id: `process-${token ?? 'initial'}`,
      boot_nonce: `boot-${token ?? 'initial'}`,
    } }),
    fenceAndStatus: async (token) => {
      if (token === 3) {
        callbackStarted = true;
        await callbackReady.promise;
      }
      return { active: null, prepared: null, retired: [] };
    },
  });
  const previousSecret = process.env.BUNGEE_PLUGIN_SECRETS_KEY;
  process.env.BUNGEE_PLUGIN_SECRETS_KEY = Buffer.alloc(32, 1).toString('base64');
  let handle: Awaited<ReturnType<typeof startMasterComposition>> | undefined;
  try {
    handle = await startMasterComposition(harness.dependencies);
    const c = harness.newBootEvent(3);
    const cRecovery = harness.ingressOptions()!.onRecovered!(c);
    for (let attempt = 0; attempt < 20 && !callbackStarted; attempt += 1) await Promise.resolve();
    expect(callbackStarted).toBeTrue();
    harness.newBootEvent(4);
    expect((harness.latestRateLimitSession() as { expectedIngress: { process_instance_id: string } }).expectedIngress.process_instance_id)
      .toBe('process-4');
    callbackReady.resolve(undefined);
    await cRecovery;
  } finally {
    callbackReady.resolve(undefined);
    await handle?.shutdown().catch(() => undefined);
    if (previousSecret === undefined) delete process.env.BUNGEE_PLUGIN_SECRETS_KEY;
    else process.env.BUNGEE_PLUGIN_SECRETS_KEY = previousSecret;
  }
});


// Capture the actual private cache without adding a production diagnostics API.
// Only the string-keyed map storing this exact snapshot is an admission cache.
function observeAdmissionCache(snapshot: RepositorySnapshot) {
  let cache: Map<string, RepositorySnapshot> | undefined;
  const original = Map.prototype.set;
  const observer = spyOn(Map.prototype, 'set').mockImplementation(function (this: Map<unknown, unknown>, key, value) {
    if (typeof key === 'string' && value === snapshot && key === `${snapshot.revision}:${snapshot.content_hash}:${HASH}`) {
      cache = this as Map<string, RepositorySnapshot>;
    }
    return original.call(this, key, value);
  });
  return { restore: () => observer.mockRestore(), cache: () => {
    expect(cache).toBeDefined();
    return cache!;
  } };
}

function changedSnapshot(revision: number) {
  const initial: RepositorySnapshot = recoverySnapshot();
  return { ...initial, revision };
}

const stoppedSnapshotRecovery = { state: 'stopped', final_reason_code: 'safety_outcome_unknown' };

test.each(['failed', 'throw', 'cancel'] as const)(
  'bounds cached revisions after repeated %s publications and recovery, retaining the old admission', async mode => {
    const initialClaim = deferred<void>();
    let current = changedSnapshot(1);
    let active: any = null;
    const cancelled = new AbortController();
    const harness = recoveryDependencies({
      primeRuntime: true,
      getSnapshot: () => current,
      getActivePublication: () => active,
      publish: async () => {
        if (mode === 'throw') throw new Error('fixture publication exception');
        if (mode === 'cancel') {
          cancelled.abort('fixture cancellation');
          throwIfPublicationCancelled(cancelled.signal);
        }
        return { kind: 'degraded', http_status: 202, error_code: 'replacement_convergence_failed',
          recovery_disposition: 'deterministic_worker_rejection', failures: [], operation: {}, serving: [harness.serving] };
      },
      recoverAndPublish: async () => { throw new Error('fixture recovery exception'); },
      startCurrent: async (options, serving) => {
        if (current.revision !== 1) return { kind: 'startup_failed', failures: [], serving: [serving] };
        await (await options.admission.prepare([serving])).commit();
        return { kind: 'startup_ready', serving: [serving] };
      },
    });
    harness.repository.claimPublicationTarget = async () => { initialClaim.resolve(); return active; };
    const admission = new WorkerAdmissionRegistry();
    const observer = observeAdmissionCache(current);
    let handle: Awaited<ReturnType<typeof startMasterComposition>> | undefined;
    try {
      handle = await startMasterComposition({ ...harness.dependencies, createAdmission: () => admission });
      await initialClaim.promise;
      observer.restore();
      const cache = observer.cache();
      for (let revision = 2; revision <= 65; revision++) {
        current = changedSnapshot(revision);
        active = { snapshot: current, operation: {} };
        const result = await harness.coordinator().publish(active, [harness.serving], cancelled.signal).catch(error => error);
        if (mode === 'failed') expect(result.kind).toBe('degraded');
        else expect(result).toBeInstanceOf(Error);
        await expect(harness.recover()).rejects.toThrow('fixture recovery exception');
        expect((await harness.coordinator().startCurrent(current, [harness.serving])).kind).toBe('startup_failed');
        expect(cache.size).toBe(2);
        expect([...cache.values()].map(value => value.revision).sort((a,b) => a-b)).toEqual([1, revision]);
        const lease = admission.acquire();
        expect(lease.worker).toEqual(harness.serving);
        expect(lease.worker!.process).toBe(harness.serving.process);
        lease.release();
      }
    } finally {
      observer.restore();
      await handle?.shutdown();
    }
  },
);

test('prunes all stopped-recovery startup exits and repeated stopped recovery without replacing the old worker', async () => {
  let current = changedSnapshot(1);
  let recovery: unknown = null;
  let starts = 0;
  const harness = recoveryDependencies({ getSnapshot: () => current, getCurrentRecovery: () => recovery,
    startCurrent: async (options, serving) => {
      starts++;
      await (await options.admission.prepare([serving])).commit();
      return { kind: 'startup_ready', serving: [serving] };
    },
  });
  const observer = observeAdmissionCache(current);
  let handle: Awaited<ReturnType<typeof startMasterComposition>> | undefined;
  let composed!: MasterProcessCoordinator;
  try {
    handle = await startMasterComposition({ ...harness.dependencies,
      createRuntime: (options) => {
        composed = options.coordinator as MasterProcessCoordinator;
        return { start: async () => {
          await composed.startCurrent(current);
          observer.restore();
          const cache = observer.cache();
          recovery = stoppedSnapshotRecovery;
          for (let revision = 2; revision <= 65; revision++) {
            current = changedSnapshot(revision);
            const outcome = await composed.startCurrent(current);
            expect(outcome.kind).toBe('startup_degraded');
            expect(outcome.serving).toEqual([harness.serving]);
            expect(cache.size).toBe(1); // Stopped startup never remembers an unused target.
            expect([...cache.values()].map(value => value.revision)).toEqual([1]);
          }
        }, shutdown: async () => undefined, reportAsynchronousFailure: () => undefined };
      },
    });
    for (let revision = 66; revision <= 129; revision++) {
      current = changedSnapshot(revision);
      expect(await composed.recoverAndPublish()).toBeNull();
      expect(observer.cache().size).toBe(2);
      expect([...observer.cache().values()].map(value => value.revision)).toEqual([1, revision]);
      expect(harness.counts().admitted).toEqual([harness.serving]);
    }
    expect(starts).toBe(1);
    expect(harness.events.filter(value => value === 'worker-spawn')).toHaveLength(0);
  } finally {
    observer.restore();
    await handle?.shutdown();
  }
});

test('retains concurrent publication snapshots until their last caller settles, then prunes them', async () => {
  let current = changedSnapshot(1);
  const blockers = [deferred<void>(), deferred<void>()];
  let calls = 0;
  const harness = recoveryDependencies({ primeRuntime: true, getSnapshot: () => current,
    publish: async () => {
      const index = calls++;
      if (index < 2) await blockers[index]!.promise;
      return { kind: 'degraded', http_status: 202, error_code: 'replacement_convergence_failed',
        recovery_disposition: 'deterministic_worker_rejection', failures: [], operation: {}, serving: [harness.serving] };
    },
  });
  const observer = observeAdmissionCache(current);
  let handle: Awaited<ReturnType<typeof startMasterComposition>> | undefined;
  let first: Promise<unknown> | undefined, second: Promise<unknown> | undefined;
  try {
    handle = await startMasterComposition(harness.dependencies);
    observer.restore();
    current = changedSnapshot(2);
    const active = { snapshot: current, operation: {} } as any;
    first = harness.coordinator().publish(active, [harness.serving]);
    second = harness.coordinator().publish(active, [harness.serving]);
    while (calls < 2) await Promise.resolve();
    current = changedSnapshot(3);
    await harness.coordinator().publish({ snapshot: current, operation: {} } as any, [harness.serving]);
    expect([...observer.cache().values()].map(value => value.revision)).toEqual([1, 2, 3]);
    blockers[0]!.resolve();
    await first;
    expect(observer.cache().size).toBe(3);
    blockers[1]!.resolve();
    await second;
    expect([...observer.cache().values()].map(value => value.revision)).toEqual([1, 3]);
    expect(harness.counts().admitted).toEqual([harness.serving]);
  } finally {
    observer.restore();
    blockers.forEach(blocker => blocker.resolve());
    await Promise.allSettled([first, second]);
    await handle?.shutdown();
  }
});

test('retains exact historical catalog snapshots for ingress handoff and removes them after release', async () => {
  const previousSecret = process.env.BUNGEE_PLUGIN_SECRETS_KEY;
  process.env.BUNGEE_PLUGIN_SECRETS_KEY = Buffer.alloc(32, 1).toString('base64');
  let current = changedSnapshot(1);
  const preparedSnapshot = changedSnapshot(8), retiredSnapshot = changedSnapshot(9);
  const historicalCatalog: Sha256Digest = `sha256:${'b'.repeat(64)}`;
  const admissionFor = (snapshot: RepositorySnapshot) => ({
    master_generation: '10000000-0000-4000-8000-000000000001', websocket_max_connections: 512, websocket_max_message_bytes: 16 * 1024 * 1024, admission_sequence: snapshot.revision,
    revision: snapshot.revision, content_hash: snapshot.content_hash, plugin_catalog_hash: historicalCatalog, workers: [],
  });
  let prepared: ReturnType<typeof admissionFor> | null = admissionFor(preparedSnapshot);
  let retired = [admissionFor(retiredSnapshot)];
  const harness = recoveryDependencies({ withIngress: true, primeRuntime: true, getSnapshot: () => current,
    publish: async () => { throw new Error('fixture publication failure'); },
  });
  const observer = observeAdmissionCache(current);
  let handle: Awaited<ReturnType<typeof startMasterComposition>> | undefined;
  try {
    handle = await startMasterComposition({ ...harness.dependencies,
      openRepository: async (path, options) => ({ ...await harness.dependencies.openRepository(path, options),
        getServingSnapshot: async key => key.plugin_catalog_hash !== historicalCatalog ? null
          : key.revision === preparedSnapshot.revision ? preparedSnapshot
          : key.revision === retiredSnapshot.revision ? retiredSnapshot : null,
      }),
      createIngressController: options => {
        const ingress = harness.dependencies.createIngressController!(options);
        ingress.trustedAdmissionRegistryIfFresh = () => ({ active: null, prepared, retired });
        return ingress;
      },
    });
    observer.restore();
    expect(observer.cache().size).toBe(3);
    expect(observer.cache().has(`8:${HASH}:${historicalCatalog}`)).toBe(true);
    expect(observer.cache().has(`9:${HASH}:${historicalCatalog}`)).toBe(true);
    current = changedSnapshot(2);
    prepared = null;
    await expect(harness.coordinator().publish({ snapshot: current, operation: {} } as any, [harness.serving])).rejects.toThrow('fixture publication failure');
    expect(observer.cache().size).toBe(3);
    expect(observer.cache().has(`8:${HASH}:${historicalCatalog}`)).toBe(false);
    expect(observer.cache().has(`9:${HASH}:${historicalCatalog}`)).toBe(true);
    retired = [];
    current = changedSnapshot(3);
    await expect(harness.coordinator().publish({ snapshot: current, operation: {} } as any, [harness.serving])).rejects.toThrow('fixture publication failure');
    expect([...observer.cache().values()].map(value => value.revision)).toEqual([1, 3]);
    expect(harness.counts().admitted).toEqual([harness.serving]);
  } finally {
    observer.restore();
    await handle?.shutdown();
    if (previousSecret === undefined) delete process.env.BUNGEE_PLUGIN_SECRETS_KEY;
    else process.env.BUNGEE_PLUGIN_SECRETS_KEY = previousSecret;
  }
});
