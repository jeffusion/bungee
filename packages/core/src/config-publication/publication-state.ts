export type PublicationExecutionStage =
  | 'initializing' | 'awaiting_replacements' | 'preparing_admission' | 'marking_draining'
  | 'committing_admission' | 'awaiting_handoff' | 'draining_workers' | 'releasing_retired'
  | 'finalizing' | 'completed';

export class PublicationStateTransitionError extends Error {
  readonly name = 'PublicationStateTransitionError';
}

const ALLOWED_TRANSITIONS: Readonly<Record<PublicationExecutionStage, readonly PublicationExecutionStage[]>> = {
  initializing: ['awaiting_replacements', 'preparing_admission', 'marking_draining', 'committing_admission', 'awaiting_handoff'],
  awaiting_replacements: ['preparing_admission'],
  preparing_admission: ['marking_draining', 'committing_admission'],
  marking_draining: ['committing_admission'],
  committing_admission: ['awaiting_handoff'],
  awaiting_handoff: ['draining_workers', 'releasing_retired'],
  draining_workers: ['releasing_retired'],
  releasing_retired: ['finalizing'],
  finalizing: ['completed'],
  completed: [],
};

/** Local progress of one run; recovery still has to obtain fresh external proof. */
export class PublicationExecutionState {
  private currentStage: PublicationExecutionStage = 'initializing';

  constructor(private retiredPresent: boolean) {}

  get stage(): PublicationExecutionStage { return this.currentStage; }
  get commitMayHaveBeenSent(): boolean { return this.stage === 'committing_admission' || this.admissionCommitted; }
  get admissionCommitted(): boolean { return this.stage === 'awaiting_handoff' || this.stage === 'draining_workers' || this.oldWorkersExited; }
  get oldWorkersExited(): boolean { return this.stage === 'releasing_retired' || this.stage === 'finalizing' || this.stage === 'completed'; }
  get hasRetiredWorkers(): boolean { return this.retiredPresent; }

  transition(next: PublicationExecutionStage): void {
    if (!ALLOWED_TRANSITIONS[this.stage].includes(next)) {
      throw new PublicationStateTransitionError(`invalid publication transition: ${this.stage} -> ${next}`);
    }
    this.currentStage = next;
  }

  noteRetiredWorkers(present: boolean): void {
    if (present) this.retiredPresent = true;
  }
}
