import { writable } from 'svelte/store';
import { forgetDispatch, retainAccepted } from '$components/domain/config/publication-state';
import { pendingPublicationKey, readPendingPublication } from '$components/domain/config/workspace';

/** The one configuration write this tab cannot yet account for. Only identities are stored. */
export type PendingConfigurationWrite = { readonly mutationId: string; readonly accepted: boolean };
export type ConfigurationWriteState = {
  readonly pending: PendingConfigurationWrite | null;
  /** False when the identity could not be written to sessionStorage: it only lives in this page. */
  readonly persisted: boolean;
};

function read(): ConfigurationWriteState {
  if (typeof sessionStorage === 'undefined') return { pending: null, persisted: true };
  try {
    return { pending: readPendingPublication(sessionStorage), persisted: true };
  } catch {
    // An unreadable marker cannot prove anything about a save. Drop it rather than
    // leaving the tab with an identity that no query could ever resolve.
    forgetDispatch();
    return { pending: null, persisted: true };
  }
}

const store = writable<ConfigurationWriteState>(read());
let persisted = true;

export const configurationWrite = {
  subscribe: store.subscribe,
  /** The request was sent but its outcome is not known yet. */
  markDispatched(mutationId: string): boolean {
    try { sessionStorage.setItem(pendingPublicationKey, mutationId); persisted = true; }
    catch { persisted = false; }
    store.set({ pending: { mutationId, accepted: false }, persisted });
    return persisted;
  },
  markAccepted(mutationId: string): boolean {
    const stored = retainAccepted(mutationId);
    persisted = persisted && stored;
    store.set({ pending: { mutationId, accepted: true }, persisted });
    return stored;
  },
  clear(): boolean {
    const removed = forgetDispatch();
    persisted = true;
    store.set({ pending: null, persisted: true });
    return removed;
  },
};
