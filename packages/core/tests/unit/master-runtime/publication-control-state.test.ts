import { expect, test } from 'bun:test';
import type { MasterPublicationOutcome } from '../../../src/config-publication';
import {
  MasterPublicationControlState, type PublicationBlockingEvidence,
} from '../../../src/master-runtime/publication-control-state';

const healthy = { configurationStorageHealthy: true, pluginStorageHealthy: true };
const trusted: PublicationBlockingEvidence = {
  ...healthy, ingressBootRecovering: false, onlineConfiguration: true, ingressRegistryFresh: true,
  admissionMatchesActive: true, hasPreparedAdmission: false, hasRetiredAdmissions: false,
};

function ready(): MasterPublicationControlState {
  const state = new MasterPublicationControlState();
  state.markStarted();
  state.markPublicationEligible();
  state.markReady();
  return state;
}

test('stopping preserves the exact historical startup milestones without keeping the gate ready', () => {
  for (const state of [new MasterPublicationControlState(), ready()]) {
    const started = state.hasStarted;
    const reachedReady = state.hasReachedReady;
    state.blockPublication();
    state.markStopping();
    state.markStarted();
    state.markPublicationEligible();
    expect(state.markReady()).toBe(false);
    expect(state.lifecycle).toBe('stopping');
    expect(state.hasStarted).toBe(started);
    expect(state.hasReachedReady).toBe(reachedReady);
    expect(state.isReady).toBe(false);
    expect(state.isPublicationEligible).toBe(false);
    expect(state.clearPublicationBlock()).toBe(false);
    expect(state.onlinePublicationBlockingReason(trusted)).toBe('runtime_stopping');
  }
});

test('defers a held-owner observation once and separates admission health from data publication eligibility', () => {
  const state = new MasterPublicationControlState();
  expect(state.requestHeldOwnerObservation()).toBe('deferred');
  expect(state.requestHeldOwnerObservation()).toBe('deferred');
  state.markStarted();
  expect(state.lifecycle).toBe('started');
  state.markPublicationEligible();
  expect(state.lifecycle).toBe('publication_eligible');
  expect(state.markReady()).toBe(true);
  expect(state.markReady()).toBe(false);
  expect(state.requestHeldOwnerObservation()).toBe('wake_now');
  state.recordOrphanCleanup(true);
  state.recordCandidateOccupancy(true);
  expect(state.orphanCleanupExitUnknown).toBe(true);
  expect(state.candidateOccupancyUnconfirmed).toBe(true);
  expect(state.admissionRecovering).toBe(true);
  state.recordCandidateOccupancy(false);
  expect(state.admissionRecovering).toBe(true);
  state.revokePublicationEligibility();
  expect(state.isPublicationEligible).toBe(false);
  expect(state.isReady).toBe(true);
});

test('chooses the first missing authority and keeps retry and cleanup gates distinct', () => {
  const booting = new MasterPublicationControlState();
  expect(booting.onlinePublicationBlockingReason(trusted)).toBe('runtime_not_ready');
  const state = ready();
  const cases = [
    [{ configurationStorageHealthy: false, pluginStorageHealthy: false, ingressBootRecovering: true }, 'config_storage_unhealthy'],
    [{ pluginStorageHealthy: false, ingressBootRecovering: true }, 'plugin_storage_unhealthy'],
    [{ ingressBootRecovering: true, ingressRegistryFresh: false }, 'ingress_boot_recovering'],
    [{ ingressRegistryFresh: false, admissionMatchesActive: false }, 'ingress_registry_stale'],
    [{ admissionMatchesActive: false, hasPreparedAdmission: true }, 'admission_mismatch'],
    [{ hasPreparedAdmission: true, hasRetiredAdmissions: true }, 'prepared_admission_pending'],
    [{ hasRetiredAdmissions: true }, 'retired_workers_draining'],
    [{ onlineConfiguration: false, ingressRegistryFresh: false }, null],
    [{}, null],
  ] as const;
  for (const [evidence, reason] of cases) expect(state.onlinePublicationBlockingReason({ ...trusted, ...evidence })).toBe(reason);
  expect(state.isRecoveryReady({ ...healthy, ingressRecoveryReady: false })).toBe(false);
  expect(state.isRecoveryReady({ ...healthy, ingressRecoveryReady: true })).toBe(true);
  expect(state.isCleanupRecoveryReady({ ...healthy, ingressRegistryFresh: false })).toBe(false);
  expect(state.isCleanupRecoveryReady({ ...healthy, ingressRegistryFresh: true })).toBe(true);
  expect(state.isCleanupRecoveryReady({ ...healthy, pluginStorageHealthy: false, ingressRegistryFresh: true })).toBe(false);
  state.markDataPlaneFatal();
  expect(state.isRecoveryReady({ ...healthy, ingressRecoveryReady: true })).toBe(false);
  expect(state.onlinePublicationBlockingReason({ ...trusted, ingressBootRecovering: true })).toBe('publication_blocked');
});

const unknown = {
  kind: 'outcome_unknown', fatal: false, code: 'control_recovering', error: new Error('unproven retirement'), serving: [], pending: [],
} as const satisfies MasterPublicationOutcome;
const degraded = {
  kind: 'degraded', http_status: 202, error_code: 'control_readiness_failed', recovery_disposition: 'retryable',
  failures: [], serving: [], operation: {} as never,
} as const satisfies MasterPublicationOutcome;
const input = { hasActiveOwner: true, ingressBootRecovering: false, allowQueueWake: true };

test('routes held-owner, retry and terminal outcomes without clearing a fatal gate', () => {
  const state = ready();
  expect(state.applyPublicationOutcome(null, { ...input, source: 'recovery' }).wakePublicationQueue).toBe(false);
  expect(state.applyPublicationOutcome(unknown, { ...input, source: 'recovery', hasActiveOwner: false }).observeHeldOwner).toBe(false);
  expect(state.applyPublicationOutcome(unknown, { ...input, source: 'prepared' }).observeHeldOwner).toBe(true);
  expect(state.gate).toBe('blocked');
  expect(state.applyPublicationOutcome(degraded, { ...input, source: 'publication', ingressBootRecovering: true }).wakeRecovery).toBe(false);
  expect(state.applyPublicationOutcome(degraded, { ...input, source: 'publication' }).wakeRecovery).toBe(true);
  expect(state.applyPublicationOutcome(degraded, { ...input, source: 'recovery' }).wakePublicationQueue).toBe(true);
  expect(state.gate).toBe('open');
  expect(state.applyPublicationOutcome({ ...degraded, recovery_disposition: 'fatal' }, { ...input, source: 'publication' }).fatalError?.code).toBe('publication_failed');
  expect(state.gate).toBe('fatal');
  expect(state.requestHeldOwnerObservation()).toBe('ignore');
  expect(state.applyPublicationOutcome(degraded, { ...input, source: 'recovery' }).wakePublicationQueue).toBe(false);
  expect(state.clearPublicationBlock()).toBe(false);
  const prepared = ready();
  expect(prepared.applyPublicationOutcome({ ...unknown, fatal: true, code: 'repository_failure' }, { ...input, source: 'prepared' }).fatalError?.message)
    .toBe('prepared configuration publication failed');
  expect(prepared.gate).toBe('fatal');
});
