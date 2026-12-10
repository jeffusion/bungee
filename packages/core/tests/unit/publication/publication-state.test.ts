import { expect, test } from 'bun:test';
import {
  PublicationExecutionState, PublicationStateTransitionError, type PublicationExecutionStage,
} from '../../../src/config-publication/publication-state';

const tail = ['releasing_retired', 'finalizing', 'completed'] as const;

test('candidate, prepared and recovered executions retain reached safety boundaries', () => {
  const paths: readonly (readonly PublicationExecutionStage[])[] = [
    ['awaiting_replacements', 'preparing_admission', 'marking_draining', 'committing_admission', 'awaiting_handoff', 'draining_workers', ...tail],
    ['marking_draining', 'committing_admission', 'awaiting_handoff', 'draining_workers', ...tail],
    ['awaiting_handoff', ...tail],
  ];
  for (const stages of paths) {
    const state = new PublicationExecutionState(false);
    expect([state.stage, state.commitMayHaveBeenSent, state.admissionCommitted, state.oldWorkersExited]).toEqual(['initializing', false, false, false]);
    expect(state.hasRetiredWorkers).toBe(false);
    state.noteRetiredWorkers(true);
    state.noteRetiredWorkers(false);
    expect(state.hasRetiredWorkers).toBe(true);
    for (const stage of stages) {
      state.transition(stage);
      const exitProven = stage === 'releasing_retired' || stage === 'finalizing' || stage === 'completed';
      const admitted = stage === 'awaiting_handoff' || stage === 'draining_workers' || exitProven;
      expect([state.stage, state.commitMayHaveBeenSent, state.admissionCommitted, state.oldWorkersExited]).toEqual([
        stage, stage === 'committing_admission' || admitted, admitted, exitProven,
      ]);
    }
  }
});

test('rejects crossing an unproven boundary or rewinding an irreversible stage', () => {
  const state = new PublicationExecutionState(true);
  expect(() => state.transition('releasing_retired')).toThrow(PublicationStateTransitionError);
  state.transition('committing_admission');
  expect(() => state.transition('draining_workers')).toThrow(PublicationStateTransitionError);
  expect(state.stage).toBe('committing_admission');
  state.transition('awaiting_handoff');
  expect(() => state.transition('preparing_admission')).toThrow(PublicationStateTransitionError);
  expect(state.admissionCommitted).toBe(true);
  expect(state.oldWorkersExited).toBe(false);
});
