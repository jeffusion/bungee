import { writable } from 'svelte/store';

export type ShellNavLayout = 'topbar' | 'rail';

const layoutKey = 'bungee.shell.nav-layout';
const pinnedKey = 'bungee.shell.rail-pinned';

function readLayout(): ShellNavLayout {
  try { return localStorage.getItem(layoutKey) === 'rail' ? 'rail' : 'topbar'; }
  catch { return 'topbar'; }
}

function write(key: string, value: string): void {
  try { localStorage.setItem(key, value); } catch { /* Storage can be unavailable; preference stays per-session. */ }
}

function createLayoutStore() {
  const { subscribe, update } = writable<ShellNavLayout>(readLayout());
  return {
    subscribe,
    set(value: ShellNavLayout) { write(layoutKey, value); update(() => value); },
    toggle() { update(current => { const next = current === 'rail' ? 'topbar' : 'rail'; write(layoutKey, next); return next; }); },
  };
}

function createPinnedStore() {
  let initial = false;
  try { initial = localStorage.getItem(pinnedKey) === 'true'; } catch { initial = false; }
  const { subscribe, update } = writable<boolean>(initial);
  return {
    subscribe,
    set(value: boolean) { write(pinnedKey, String(value)); update(() => value); },
    toggle() { update(current => { const next = !current; write(pinnedKey, String(next)); return next; }); },
  };
}

/** Preferred desktop navigation chrome: the 48px keycap top bar or the icon rail without a header. */
export const shellNavLayout = createLayoutStore();
/** Keeps the rail submenu panel open after a page is selected; persisted so a reload restores it. */
export const railPinned = createPinnedStore();

/** Aggregated control-plane health shown by both navigation layouts. */
export type RuntimeStatus = { state: 'online' | 'degraded' | 'syncing'; workers: number | null };
