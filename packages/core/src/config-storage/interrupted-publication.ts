import { SQLiteError, type Database } from 'bun:sqlite';
import { resolve } from 'node:path';
import { inPlaceAdmissionCompatible } from '../ingress/admission-set';
import { KERNEL_CLOCK_DOMAIN } from '../master-runtime/kernel-monotonic-clock';
import { parsePluginSecretsKey } from '../plugin-control/host';
import { probeExistingProcessLifetimeGuard, probeRebootedPublicationProcessLifetimeGuard, processLifetimeHostBootId,
  type ProcessLifetimeRetirementFence } from '../supervision/process-lifetime-guard';
import { readActivePublication } from './active-publication';
import { canonicalJson } from './content-hash';
import { readActiveRevision } from './current-revision';
import { holdsIngressLockForHostRecovery, readCheckedIngressLockBinding } from './ingress-lock-binding';
import { readActiveInPlacePublication, readInPlacePublication, type InPlacePublicationRecord } from './in-place-publication-store';
import { checkInterruptedWorkerDescriptor, type InPlaceDescriptorEvidence } from './interrupted-worker-descriptor';
import { readPublicationRecoveryBarrier } from './recovery-store';
import { VerifiedPublicationHostReboot } from './recovery-host-proof';
import { assertPublicationServingAttemptsExited, readPublicationRetirement, readPublicationServingSet,
  type PublicationRetirementMember, type PublicationServingMember } from './retirement-store';
import { CURRENT_RUNTIME_EPOCH, isCurrentRuntimeOperation, readRuntimeEpoch, recordInterruptedPublicationCutover,
  type ColdStartResult } from './runtime-cutover';
import { sqliteGet } from './sqlite-query';
import { readCurrentWorkerLaunch, readWorkerLaunchAllocationFacts, readWorkerLaunchInventory } from './worker-launch-store';
import type { ActiveConfigurationPublication } from './repository-types';

type FrozenWorker = {
  member: PublicationServingMember | PublicationRetirementMember;
  kernelBootId: string;
  settled: boolean;
  exitDeadlineNs: string | null;
  inPlace?: InPlaceDescriptorEvidence;
};

function savedContentHash(db: Database, revision: number): string | undefined {
  return sqliteGet<{ content_hash: string }, [number]>(db,
    'SELECT content_hash FROM configuration_revisions WHERE revision=?', revision)?.content_hash;
}

function readInPlaceWorkers(db: Database, ledger: InPlacePublicationRecord, active: ActiveConfigurationPublication): FrozenWorker[] | null {
  const { previous_admission: previous, candidate_admission: candidate, worker_proofs: proofs } = ledger;
  if (active.operation.drain_recovery_generation !== 0 || !inPlaceAdmissionCompatible(previous, candidate)
    || previous.revision !== ledger.previous_revision || previous.revision >= candidate.revision
    || previous.content_hash !== ledger.previous_content_hash || savedContentHash(db, previous.revision) !== previous.content_hash
    || candidate.revision !== active.snapshot.revision || candidate.content_hash !== active.snapshot.content_hash
    || candidate.plugin_catalog_hash !== ledger.plugin_catalog_hash || candidate.plugin_catalog_hash !== active.plugin_catalog_hash
    || candidate.workers.length !== active.targets.length || proofs.length !== candidate.workers.length
    || proofs.some((proof, index) => {
      const worker = candidate.workers[index]!;
      return proof.identity.master_generation !== worker.master_generation || proof.identity.worker_instance_id !== worker.worker_instance_id
        || proof.identity.worker_slot !== worker.worker_slot || proof.boot_nonce !== worker.boot_nonce || proof.private_port !== worker.private_port
        || proof.prepared_revision !== candidate.revision || proof.prepared_content_hash !== candidate.content_hash
        || proof.prepared_plugin_catalog_hash !== candidate.plugin_catalog_hash;
    })) return null;
  const workers: FrozenWorker[] = [];
  for (const proof of proofs) {
    const launch = readCurrentWorkerLaunch(db, proof.identity.worker_instance_id);
    if (!launch?.admitted || launch.allocation?.mutation_id === ledger.mutation_id) return null;
    workers.push({
      member: { identity: proof.identity, boot_nonce: proof.boot_nonce, pid: proof.pid, private_port: proof.private_port,
        revision: candidate.revision, content_hash: candidate.content_hash, plugin_catalog_hash: candidate.plugin_catalog_hash,
        publication: null, guard: launch.guard, kernel_boot_id: proof.kernel_boot_id },
      kernelBootId: proof.kernel_boot_id, settled: false, exitDeadlineNs: null,
      inPlace: { previousVersion: previous, allocation: launch.allocation },
    });
  }
  return workers;
}

/** Runs inside the storage writer transaction. The caller holds every fence until commit. */
export function recoverInterruptedPublication(db: Database, ingressLockPath: string, fences: ProcessLifetimeRetirementFence[]): ColdStartResult {
  const revision = readActiveRevision(db);
  const runtimeEpoch = readRuntimeEpoch(db);
  let workerCount = 0;
  const result = (status: ColdStartResult['status'], reason_code: string | null = null): ColdStartResult => ({
    status, reason_code, revision, runtime_epoch: status === 'recovered' ? runtimeEpoch + 1 : runtimeEpoch, worker_count: workerCount,
  });
  if (process.platform !== 'linux') return result('skipped', 'unsupported_platform');
  const active = readActivePublication(db);
  if (active === null || (active.operation.state !== 'publishing' && active.operation.state !== 'draining') ||
      active.operation.committed_revision !== revision) {
    return result('skipped', 'no_current_interrupted_publication');
  }
  const operation = active.operation;
  const mutationId = operation.mutation_id;
  const generation = operation.drain_recovery_generation;
  const ingressBinding = readCheckedIngressLockBinding(db, ingressLockPath, mutationId, generation);
  if (typeof ingressBinding === 'string') return result('blocked', ingressBinding);
  if (readPublicationRecoveryBarrier(db) !== null) return result('blocked', 'recovery_pending');
  if (sqliteGet<{ mutation_id: string }, [string]>(db, `SELECT r.mutation_id FROM configuration_retirements r
    JOIN configuration_operations o USING(mutation_id)
    WHERE r.state<>'released' AND o.runtime_epoch=${CURRENT_RUNTIME_EPOCH} AND r.mutation_id<>? LIMIT 1`, mutationId)) {
    return result('blocked', 'other_retirement_pending');
  }
  if (!operation.prepare_started || operation.cancel_requested || active.targets.length === 0 ||
      active.targets.some(target => target.state !== 'converged')) {
    return result('blocked', 'publication_evidence_incomplete');
  }

  let hostBootId: string;
  try { hostBootId = processLifetimeHostBootId(); }
  catch { return result('blocked', 'guard_domain_unavailable'); }
  const originalBootId = ingressBinding.host_boot_id ?? hostBootId;
  let reboot: VerifiedPublicationHostReboot | undefined;
  if (originalBootId !== hostBootId) {
    const verification = VerifiedPublicationHostReboot.verify({ ...ingressBinding, host_boot_id: originalBootId }, hostBootId);
    if ('reason' in verification) return result('blocked', verification.reason);
    if (!holdsIngressLockForHostRecovery(ingressBinding)) return result('blocked', 'ingress_lock_not_held');
    reboot = verification.proof;
  }
  const unsettled: FrozenWorker[] = [];
  try {
    const ledger = readInPlacePublication(db, mutationId);
    const activeLedger = readActiveInPlacePublication(db);
    let workers: FrozenWorker[];
    if (activeLedger !== null && activeLedger.mutation_id !== mutationId) return result('blocked', 'in_place_publication_pending');
    if (ledger !== null) {
      if (readPublicationServingSet(db, mutationId, generation) !== null || readPublicationRetirement(db, mutationId) !== null) {
        return result('blocked', 'worker_evidence_conflict');
      }
      const inPlaceWorkers = readInPlaceWorkers(db, ledger, active);
      if (inPlaceWorkers === null) return result('blocked', 'publication_evidence_incomplete');
      workers = inPlaceWorkers;
    } else {
      const serving = readPublicationServingSet(db, mutationId, generation);
      const retirement = readPublicationRetirement(db, mutationId);
      if (serving === null || retirement === null || retirement.generation > generation) {
        return result('blocked', 'publication_evidence_incomplete');
      }
      assertPublicationServingAttemptsExited(db, mutationId, serving);
      if (serving.workers.some(worker => worker.revision !== revision || worker.content_hash !== active.snapshot.content_hash ||
        worker.plugin_catalog_hash !== active.plugin_catalog_hash) || retirement.members.some(worker => worker.revision >= revision ||
        worker.publication?.mutation_id === mutationId)) {
        return result('blocked', 'worker_evidence_conflict');
      }
      const retirementEvidence = new Map(retirement.evidence.map(evidence => [evidence.member_id, evidence]));
      if (retirement.evidence.some(evidence => evidence.cleanup_state === 'failed')) {
        return result('blocked', 'worker_cleanup_failed');
      }
      workers = serving.workers.map(member => ({ member, kernelBootId: member.kernel_boot_id,
        settled: false, exitDeadlineNs: null }));
      const previousHashes = new Map<number, string | undefined>();
      for (const member of retirement.members) {
        const evidence = retirementEvidence.get(member.identity.worker_instance_id)!;
        if (!previousHashes.has(member.revision)) previousHashes.set(member.revision, savedContentHash(db, member.revision));
        if (previousHashes.get(member.revision) !== member.content_hash ||
            (evidence.start_boot_id !== null && evidence.start_boot_id !== member.deadline_boot_id) ||
            (evidence.exit_boot_id !== null && evidence.exit_boot_id !== member.deadline_boot_id) ||
            (retirement.state === 'released' && evidence.exit_state !== 'confirmed')) {
          return result('blocked', 'worker_evidence_conflict');
        }
        workers.push({ member, kernelBootId: member.deadline_boot_id,
          settled: evidence.exit_state === 'confirmed' && evidence.cleanup_state === 'success', exitDeadlineNs: evidence.exit_deadline_ns });
      }
    }
    workerCount = workers.length;
    const identities = new Set<string>();
    const inodes = new Set<string>();
    const paths = new Set<string>();
    for (const worker of workers) {
      const { member, kernelBootId, settled, inPlace } = worker;
      const id = member.identity.worker_instance_id;
      const guard = member.guard;
      const launch = readCurrentWorkerLaunch(db, id);
      if (guard === null || launch === null) return result('blocked', 'worker_evidence_missing');
      const inode = `${guard.device}:${guard.inode}`;
      if (identities.has(id) || inodes.has(inode) || paths.has(guard.path) || launch.not_started ||
        (launch.cleanup_released && !launch.exited) ||
        KERNEL_CLOCK_DOMAIN + guard.host_boot_id !== kernelBootId ||
        canonicalJson(member.identity) !== canonicalJson(launch.identity) || canonicalJson(guard) !== canonicalJson(launch.guard)) {
        return result('blocked', 'worker_evidence_conflict');
      }
      identities.add(id);
      inodes.add(inode);
      paths.add(guard.path);
      if (guard.host_boot_id !== originalBootId) return result('blocked', 'worker_guard_domain');
      const allocation = launch.allocation;
      const publication = inPlace === undefined ? member.publication : inPlace.allocation;
      if (publication === null) {
        if (allocation !== null) return result('blocked', 'worker_evidence_conflict');
      } else {
        if (allocation === null || allocation.mutation_id !== publication.mutation_id ||
            allocation.worker_slot !== member.identity.worker_slot || allocation.attempt_no !== publication.attempt_no ||
            !isCurrentRuntimeOperation(db, allocation.mutation_id)) {
          return result('blocked', 'worker_evidence_conflict');
        }
        const facts = readWorkerLaunchAllocationFacts(db, allocation);
        if (facts === null || facts.reserved_at === null || facts.launch?.identity.worker_instance_id !== id || facts.not_started_at !== null) {
          return result('blocked', 'worker_evidence_conflict');
        }
      }
      if (!settled && !(launch.exited && launch.cleanup_released)) {
        // Current replacement candidates have immutable attempt and serving
        // authority before ingress can commit or persist admission.
        if (!launch.admitted && 'drain_id' in member) return result('blocked', 'worker_admission_missing');
        unsettled.push(worker);
      }
    }
    for (const entry of readWorkerLaunchInventory(db)) {
      if (entry.kind === 'reservation') return result('blocked', 'worker_reservation_pending');
      if (!identities.has(entry.launch.identity.worker_instance_id)) return result('blocked', 'other_worker_launch_pending');
    }
  } catch (error) {
    if (error instanceof SQLiteError) throw error;
    return result('blocked', 'publication_evidence_invalid');
  }

  for (const { member } of unsettled) {
    const probe = reboot === undefined ? probeExistingProcessLifetimeGuard(member.guard)
      : probeRebootedPublicationProcessLifetimeGuard(member.guard, reboot);
    if (probe.kind === 'live') return result('blocked', 'worker_guard_live');
    if (probe.kind === 'unknown') return result('blocked', `worker_guard_${probe.reason}`);
    fences.push(probe.fence);
  }
  if (unsettled.length > 0) {
    let material;
    try { material = parsePluginSecretsKey(process.env.BUNGEE_PLUGIN_SECRETS_KEY); }
    catch { return result('blocked', 'worker_descriptor_key_unavailable'); }
    if (material === undefined) return result('blocked', 'worker_descriptor_key_unavailable');
    const directory = resolve(db.filename, '..', 'runtime', runtimeEpoch === 0 ? 'workers' : `workers-${runtimeEpoch}`);
    for (const { member, exitDeadlineNs, inPlace } of unsettled) {
      const path = resolve(directory, `${member.identity.worker_instance_id}.json`);
      const reason = checkInterruptedWorkerDescriptor(path, member, material.key, exitDeadlineNs, inPlace);
      if (reason !== null) return result('blocked', reason);
    }
  }
  const finalIngressBinding = readCheckedIngressLockBinding(db, ingressLockPath, mutationId, generation);
  if (typeof finalIngressBinding === 'string') return result('blocked', finalIngressBinding);
  if (reboot !== undefined) {
    let finalBootId: string;
    try { finalBootId = processLifetimeHostBootId(); }
    catch { return result('blocked', 'guard_domain_unavailable'); }
    if (!reboot.covers(originalBootId, finalBootId) || finalIngressBinding.host_boot_id !== originalBootId) {
      return result('blocked', 'host_recovery_proof_invalid');
    }
    const verification = VerifiedPublicationHostReboot.verify({ ...finalIngressBinding, host_boot_id: finalIngressBinding.host_boot_id }, finalBootId);
    if ('reason' in verification) return result('blocked', verification.reason);
    if (!holdsIngressLockForHostRecovery(finalIngressBinding)) return result('blocked', 'ingress_lock_not_held');
  }
  if (fences.some(fence => !fence.isCurrent())) return result('blocked', 'worker_guard_changed');
  recordInterruptedPublicationCutover(db, runtimeEpoch + 1, revision, mutationId, hostBootId);
  return result('recovered');
}
