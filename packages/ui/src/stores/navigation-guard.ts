import { get, readable, writable } from 'svelte/store';
import { loc, location } from 'svelte-spa-router';
import { _ } from '$i18n';
import { isAuthenticated } from './auth';
import { confirmAction } from './confirmation';

export const settingsDirty = writable(false);
export const dashboardDirty = writable(false);
export const menuDirty = writable(false);
export const editorDirty = writable(false);
const hasUnsavedChanges = () => get(settingsDirty) || get(dashboardDirty) || get(menuDirty) || get(editorDirty);

/** Gate the existing router store, not a second router. Keep the editor mounted until a decision. */
export const guardedLocation = readable(get(location), set => {
  if (typeof window === 'undefined') return;
  let current = get(location);
  let currentHash = window.location.hash;
  set(current);
  let asking = false;
  const show = (target: string, hash: string, replace = false) => {
    const url = new URL(window.location.href);
    url.hash = hash;
    const changed = window.location.hash !== url.hash;
    const oldURL = window.location.href;
    if (changed) {
      if (replace) history.replaceState(history.state, '', url);
      else history.pushState(history.state, '', url);
    }
    current = target;
    currentHash = hash;
    set(target);
    if (changed) window.dispatchEvent(new HashChangeEvent('hashchange', { oldURL, newURL: url.href }));
  };
  const beforeUnload = (event: BeforeUnloadEvent) => {
    if (hasUnsavedChanges()) { event.preventDefault(); event.returnValue = ''; }
  };
  const click = (event: MouseEvent) => {
    if (!hasUnsavedChanges() || event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    const anchor = (event.target as Element | null)?.closest?.('a');
    if (!anchor || anchor.hasAttribute('download') || (anchor.target && anchor.target !== '_self')) return;
    const url = new URL(anchor.href, window.location.href);
    if (url.origin !== window.location.origin || url.pathname !== window.location.pathname || !url.hash.startsWith('#/')) return;
    event.preventDefault(); event.stopImmediatePropagation();
    window.location.hash = url.hash;
  };
  window.addEventListener('beforeunload', beforeUnload);
  document.addEventListener('click', click, true);
  const unsubscribe = loc.subscribe(({ location: target }) => {
    const pendingHash = window.location.hash;
    if (target === current) {
      if (!asking) currentHash = pendingHash;
      return;
    }
    if (!hasUnsavedChanges() || !get(isAuthenticated)) {
      current = target; currentHash = pendingHash; set(target); return;
    }
    if (asking) { show(current, currentHash, true); return; }
    asking = true;
    const t = get(_);
    void confirmAction(get(dashboardDirty)
      ? { title: t('dashboardLayout.discardTitle'), message: t('dashboardLayout.discardMessage'), confirmText: t('dashboardLayout.discard'), cancelText: t('dashboardLayout.keepEditing') }
      : get(menuDirty) ? { title: t('menus.leaveTitle'), message: t('menus.leaveWarning'), confirmText: t('menus.discard'), cancelText: t('menus.keepEditing') }
      : get(editorDirty) ? { title: t('editor.leaveTitle'), message: t('editor.leaveWarning'), confirmText: t('editor.leaveDiscard'), cancelText: t('editor.stay') }
      : { title: t('settings.leaveTitle'), message: t('settings.leaveWarning'), confirmText: t('settings.leaveDiscard'), cancelText: t('settings.stay') }).then(leave => {
      asking = false;
      if (leave) {
        settingsDirty.set(false); dashboardDirty.set(false); menuDirty.set(false); editorDirty.set(false);
        show(target, pendingHash);
      } else show(current, currentHash, true);
    });
  });
  return () => { unsubscribe(); document.removeEventListener('click', click, true); window.removeEventListener('beforeunload', beforeUnload); };
});
