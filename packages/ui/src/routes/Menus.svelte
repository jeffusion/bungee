<script lang="ts">
  import { onDestroy, tick, untrack } from 'svelte';
  import { createDefaultMenuLayout, reconcileMenuLayout, defaultMenuGroup, type MenuLayout, type MenuNode, type MenuPage, type MenuSnapshot } from '@jeffusion/bungee-types';
  import { _, isLoading } from '$i18n';
  import { menus, acceptMenus, refreshMenus, menuSessionGuard } from '$stores/menus';
  import { menuDirty } from '$stores/navigation-guard';
  import { confirmAction, confirmation } from '$stores/confirmation';
  import { MenusAPI } from '$api/menus';
  import { ApiError } from '$api/client';
  import { getPluginText } from '$utils/plugin-i18n';
  import { PanelCard, IndustrialDialog, StatusBadge, SystemAlertBar } from '$components/industrial';
  import * as DropdownMenu from '$components/ui/dropdown-menu';
  import Ellipsis from 'lucide-svelte/icons/ellipsis';
  import Eye from 'lucide-svelte/icons/eye';
  import RefreshCw from 'lucide-svelte/icons/refresh-cw';
  import RotateCcw from 'lucide-svelte/icons/rotate-ccw';
  import BookOpen from 'lucide-svelte/icons/book-open';
  import FolderPlus from 'lucide-svelte/icons/folder-plus';
  import ChevronsUpDown from 'lucide-svelte/icons/chevrons-up-down';
  import Undo2 from 'lucide-svelte/icons/undo-2';
  import Save from 'lucide-svelte/icons/save';
  import { Button, buttonVariants } from '$components/ui/button';
  import MenuEditorRow from '$components/domain/menu/MenuEditorRow.svelte';
  import MenuTree from '$components/domain/menu/MenuTree.svelte';
  import IconPicker from '$components/domain/menu/IconPicker.svelte';
  import MenuIcon from '$components/domain/menu/MenuIcon.svelte';
  import {
    effectiveMenu, menuGroupLabel, editableMenuLayout, menuNodeKey, moveMenuNode, moveMenuPage,
    dissolveMenuGroup, reorderMenuNodes, sameMenuLayout, resolveMenuDrop, stepKeyboardMenuMove,
    summarizeMenuMetrics, type MenuTreeRect, type MenuDropPlan,
  } from '$components/domain/menu/menu-model';

  const t = (key: string, values?: Record<string, string | number>) => $isLoading ? '' : $_(`menus.${key}`, values ? { values } : undefined);
  const pageLabel = (page: MenuPage) => $isLoading ? '' : page.source === 'plugin' ? getPluginText(page.label, page.pluginName ?? '', $_) : $_(page.label);

  let base = $state<MenuSnapshot | null>(null), draft = $state<MenuLayout>([]), saving = $state(false), status = $state(''), uncertain = $state(false), conflict = $state(false);
  let editorSession = -1;
  let iconTarget = $state<string | null>(null), pickerOpen = $state(false), alive = true;
  let iconOpener = $state<HTMLElement | null>(null);
  const dirty = $derived(base !== null && !sameMenuLayout(draft, base.layout));
  let previewOpen = $state(false), catalogOpen = $state(false), pageActionsOpen = $state(false), renamingGroup = $state<string | null>(null);
  let collapsedGroups = $state<Set<string>>(new Set());
  let pendingPageAction = $state<(() => void) | null>(null);
  let catalogOpener = $state<HTMLElement | null>(null);
  let previewExpanded = $state<string | null>(null);
  function pageActionLifecycle() { return { destroy() {
    const action = pendingPageAction; pendingPageAction = null; if (alive && !saving) action?.();
  } }; }
  const groupErrors = $derived.by(() => {
    const errors = new Map<string, string>();
    if ($isLoading) return errors;
    const titles = draft.filter(node => node.kind === 'group').map(node => ({ id: node.id, title: menuGroupLabel(node, key => $_(key)).trim() }));
    for (const item of titles) {
      if (!item.title) errors.set(item.id, 'groupNameRequired');
      else if (titles.some(other => other.id !== item.id && other.title === item.title)) errors.set(item.id, 'groupNameDuplicate');
    }
    return errors;
  });
  const invalidGroup = $derived(groupErrors.size > 0);
  const serverChanged = $derived(base !== null && $menus.available && base.revision !== $menus.snapshot.revision);
  const catalog = $derived([...$menus.snapshot.catalog, ...(base?.catalog ?? []).filter(page => !$menus.snapshot.catalog.some(current => current.id === page.id)).map(page => ({ ...page, available: false }))]);
  const availableCatalog = $derived(catalog.filter(page => page.available));
  const editorLayout = $derived(editableMenuLayout(draft, catalog));
  const groups = $derived($isLoading ? [] : draft.filter(node => node.kind === 'group').map(node => ({ id: node.id, label: menuGroupLabel(node, key => $_(key)) })));
  const preview = $derived($isLoading ? [] : effectiveMenu(draft, catalog, '/menus', pageLabel, key => $_(key)));
  const metrics = $derived($isLoading || !base ? { topEntries: 0, visibleGroups: 0, visibleTopPages: 0, totalAvailablePages: 0, visiblePages: 0, hiddenPages: 0 }
    : summarizeMenuMetrics(draft, catalog, preview));
  const targetNode = $derived(draft.flatMap(node => node.kind === 'page' ? [node] : [node, ...node.children]).find(node => menuNodeKey(node) === iconTarget));
  const targetDefault = $derived(targetNode?.kind === 'page' ? catalog.find(page => page.id === targetNode.pageId)?.defaultIcon ?? 'lucide:file-question' : targetNode?.kind === 'group' ? defaultMenuGroup(targetNode.id)?.icon ?? 'lucide:folder' : 'lucide:folder');
  const hiddenParentKeys = $derived(new Set(draft.flatMap(node => node.kind === 'group' && !node.visible ? [node.id] : [])));
  const previewItems = $derived(preview.filter(item => item.kind === 'page' || item.active || previewExpanded === item.id));

  // --- Keyboard grab-move-drop and pointer drag state ---
  type DragGesture = {
    pointerId: number; key: string; group: boolean; startX: number; startY: number; x: number; y: number;
    offsetX: number; offsetY: number; width: number; label: string; icon: string; active: boolean;
    validDrop: boolean; collapsed: Set<string>; handle: HTMLButtonElement | null;
  };
  let gesture = $state<DragGesture | null>(null);
  let dropPlan = $state<MenuDropPlan | null>(null);
  let dragOutside = $state(false);
  const dragging = $derived(gesture?.active ? gesture.key : null);
  const dropInside = $derived(dropPlan?.target.kind === 'into-group' ? dropPlan.target.groupId : null);
  let keyboardGrabbed = $state<string | null>(null);
  let keyboardSnapshot = $state<MenuLayout | null>(null);
  let keyboardHint = $state('');
  let announcement = $state('');
  let announceTimer: ReturnType<typeof setTimeout> | undefined;
  function announceLater(message: string, delay = 60) {
    if (announceTimer !== undefined) clearTimeout(announceTimer);
    announcement = '';
    announceTimer = setTimeout(() => { announcement = message; announceTimer = undefined; }, delay);
  }
  let scrollFrame = 0, lastScrollFrame = 0, hoverExpandTimer: ReturnType<typeof setTimeout> | undefined;
  let savedBodyCursor = '', savedBodyUserSelect = '';
  let keyboardNavigation = $state(false);

  $effect(() => {
    const snapshot = $menus.snapshot, session = $menus.session, draggingNow = dragging !== null;
    untrack(() => {
      if (session !== editorSession) { editorSession = session; pickerOpen = false; previewOpen = false; catalogOpen = false; renamingGroup = null; collapsedGroups = new Set(); previewExpanded = null; clearDrag(); clearKeyboardGrab(); saving = false; status = ''; apply(snapshot); }
      else if (!dirty && !saving && !draggingNow && keyboardGrabbed === null) apply(snapshot);
    });
  });
  $effect(() => { menuDirty.set(dirty); });
  $effect(() => { if (saving) { cancelDrag(); clearKeyboardGrab(); } });
  onDestroy(() => { alive = false; clearDrag(); clearKeyboardGrab(); menuDirty.set(false); if (announceTimer !== undefined) clearTimeout(announceTimer); });

  function apply(snapshot: MenuSnapshot) { renamingGroup = null; base = structuredClone($state.snapshot(snapshot)); draft = structuredClone($state.snapshot(snapshot.layout)); uncertain = false; conflict = false; }
  function changed(next: MenuLayout) { draft = next; if (!uncertain && !conflict) status = ''; }
  function update(key: string, replacement: MenuNode) {
    // Rows project available children; edits must retain inactive page preferences.
    const original = draft.find(node => node.kind === 'group' && node.id === key);
    if (replacement.kind === 'group' && original?.kind === 'group') replacement = { ...replacement, children: original.children };
    changed(draft.map(node => menuNodeKey(node) === key ? replacement : node.kind === 'group'
      ? { ...node, children: node.children.map(child => child.pageId === key && replacement.kind === 'page' ? replacement : child) } : node));
  }
  function groupLabel(node: MenuNode) { return node.kind === 'group' ? ($isLoading ? '' : menuGroupLabel(node, key => $_(key))) : catalog.find(page => page.id === node.pageId) ? pageLabel(catalog.find(page => page.id === node.pageId)!) : node.pageId; }
  function addGroup() {
    const id = `group:${crypto.randomUUID()}`;
    changed([...draft, { kind: 'group', id, title: t('untitled'), visible: true, children: [] }]);
    renamingGroup = id;
    void tick().then(() => document.getElementById(`menu-row-${encodeURIComponent(id)}-children`) ?? document.getElementById(`menu-row-${encodeURIComponent(id)}`)?.scrollIntoView({ block: 'nearest' }));
  }
  function toggleGroup(id: string) {
    const next = new Set(collapsedGroups);
    if (next.has(id)) next.delete(id); else next.add(id);
    collapsedGroups = next;
  }
  function collapseAll() { collapsedGroups = new Set(editorLayout.filter(node => node.kind === 'group').map(node => node.id)); }
  function expandAll() { collapsedGroups = new Set(); }
  function movePage(pageId: string, target: string | null, before?: string) {
    changed(moveMenuPage(draft, pageId, target, before));
    if (target && collapsedGroups.has(target)) toggleGroup(target);
  }
  function selectIcon(key: string, event: MouseEvent) { iconOpener = event.currentTarget as HTMLElement; iconTarget = key; pickerOpen = true; }
  function iconChosen(icon?: string) { if (!targetNode || !iconTarget) return; const { icon: previous, ...rest } = targetNode; update(iconTarget, icon ? { ...rest, icon } : rest); }

  // --- Pointer drag engine ---
  function setBodyDragStyles() {
    savedBodyCursor = document.body.style.cursor; savedBodyUserSelect = document.body.style.userSelect;
    document.body.style.cursor = 'grabbing'; document.body.style.userSelect = 'none';
  }
  function restoreBodyDragStyles() {
    document.body.style.cursor = savedBodyCursor; document.body.style.userSelect = savedBodyUserSelect;
  }
  function cancelHoverExpand() { if (hoverExpandTimer !== undefined) { clearTimeout(hoverExpandTimer); hoverExpandTimer = undefined; } }
  function clearDrag() {
    if (scrollFrame) cancelAnimationFrame(scrollFrame);
    scrollFrame = 0; lastScrollFrame = 0; cancelHoverExpand();
    if (gesture?.active) restoreBodyDragStyles();
    gesture = null; dropPlan = null; dragOutside = false;
  }
  function cancelDrag() {
    const previous = gesture;
    if (previous?.active) { collapsedGroups = previous.collapsed; announceLater(t('announcedCancelled')); }
    clearDrag();
    if (previous?.active) void tick().then(() => {
      const handle = document.getElementById(`menu-row-${encodeURIComponent(previous.key)}-drag`);
      handle?.focus({ preventScroll: true });
      if (keyboardNavigation) handle?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    });
  }
  function clearKeyboardGrab(restore = false) {
    if (keyboardGrabbed !== null && restore && keyboardSnapshot) changed(keyboardSnapshot);
    keyboardGrabbed = null; keyboardSnapshot = null; keyboardHint = '';
  }
  function scrollEdge() {
    scrollFrame = 0;
    if (!gesture?.active) return;
    const now = performance.now();
    const dt = Math.min(32, Math.max(0, now - lastScrollFrame));
    lastScrollFrame = now;
    const zone = 56;
    const edge = gesture.y < zone ? 'top' : gesture.y > innerHeight - zone ? 'bottom' : null;
    const speed = edge === 'top' ? -Math.min(18, (zone - gesture.y) / 2 + 2) * (dt / 16.67)
      : edge === 'bottom' ? Math.min(18, (gesture.y - (innerHeight - zone)) / 2 + 2) * (dt / 16.67) : 0;
    if (speed) window.scrollBy(0, speed);
    if (edge || dropPlan) refreshDropPlan();
    scrollFrame = requestAnimationFrame(scrollEdge);
  }
  function measureTreeRows(): { tree: { top: number; bottom: number; left: number; right: number }; rows: MenuTreeRect[] } | null {
    const treeEl = document.querySelector<HTMLElement>('[data-testid="menu-layout-tree"]');
    if (!treeEl) return null;
    const bounds = treeEl.getBoundingClientRect();
    const rows: MenuTreeRect[] = [];
    for (const block of treeEl.querySelectorAll<HTMLElement>('[data-menu-block]')) {
      const blockKey = block.dataset.menuBlock!;
      const blockRect = block.getBoundingClientRect();
      const parent = block.dataset.menuParent || null;
      const collapsed = block.dataset.collapsed === 'true';
      const childCount = Number(block.dataset.childCount || '0');
      const headerEl = block.querySelector<HTMLElement>(':scope > [data-testid="menu-editor-row"]');
      const headerRect = headerEl?.getBoundingClientRect() ?? blockRect;
      const childEl = block.querySelector<HTMLElement>(':scope > [data-menu-children]');
      const childLeft = childEl ? childEl.getBoundingClientRect().left + 24 : undefined;
      rows.push({ key: blockKey, kind: block.dataset.kind === 'group' ? 'group' : 'page', parent,
        top: headerRect.top, bottom: headerRect.bottom, blockBottom: blockRect.bottom,
        left: blockRect.left, right: blockRect.right, collapsed, childCount, childLeft });
    }
    return { tree: { top: bounds.top, bottom: bounds.bottom, left: bounds.left, right: bounds.right }, rows };
  }
  function refreshDropPlan() {
    if (!gesture?.active) return false;
    const measured = measureTreeRows();
    if (!measured) { dropPlan = null; dragOutside = false; return false; }
    const plan = resolveMenuDrop({
      layout: draft, draggedKey: gesture.key, draggedIsGroup: gesture.group,
      pointerX: gesture.x, pointerY: gesture.y, treeRect: measured.tree, rows: measured.rows,
    });
    dropPlan = plan;
    dragOutside = plan === null;
    if (plan?.target.kind === 'into-group' && collapsedGroups.has(plan.target.groupId)) {
      if (hoverExpandTimer === undefined) {
        const targetId = plan.target.groupId;
        hoverExpandTimer = setTimeout(() => {
          hoverExpandTimer = undefined;
          if (gesture?.active && dropPlan?.target.kind === 'into-group' && dropPlan.target.groupId === targetId && collapsedGroups.has(targetId)) {
            toggleGroup(targetId);
            refreshDropPlan();
          }
        }, 500);
      }
    } else cancelHoverExpand();
    return plan !== null;
  }
  function startDrag(event: PointerEvent, key: string, handle: HTMLButtonElement | null) {
    if (saving || gesture || event.button !== 0 || !event.isPrimary) return;
    const node = draft.flatMap(node => node.kind === 'group' ? [node, ...node.children] : [node]).find(node => menuNodeKey(node) === key);
    if (!node) return;
    event.preventDefault();
    handle?.focus({ preventScroll: true });
    if (handle) { try { handle.setPointerCapture(event.pointerId); } catch { /* synthetic pointers have no active capture */ } }
    const bounds = handle?.closest('[data-testid="menu-editor-row"]')?.getBoundingClientRect() ?? handle?.getBoundingClientRect();
    const width = Math.min(300, Math.max(200, bounds?.width ?? 240));
    gesture = {
      pointerId: event.pointerId, key, group: node.kind === 'group', startX: event.clientX, startY: event.clientY,
      x: event.clientX, y: event.clientY, offsetX: 14, offsetY: 10, width, label: groupLabel(node),
      icon: node.icon ?? (node.kind === 'group' ? defaultMenuGroup(node.id)?.icon ?? 'lucide:folder' : catalog.find(page => page.id === node.pageId)?.defaultIcon ?? 'lucide:file-question'),
      active: false, validDrop: false, collapsed: new Set(collapsedGroups), handle,
    };
  }
  function moveDrag(event: PointerEvent) {
    if (!gesture || event.pointerId !== gesture.pointerId) return;
    gesture.x = event.clientX; gesture.y = event.clientY;
    if (!gesture.active && Math.hypot(event.clientX - gesture.startX, event.clientY - gesture.startY) < 5) return;
    if (!gesture.active) {
      event.preventDefault();
      gesture.active = true; dragOutside = false;
      setBodyDragStyles();
      lastScrollFrame = performance.now();
      if (!scrollFrame) scrollFrame = requestAnimationFrame(scrollEdge);
    }
    gesture.validDrop = refreshDropPlan();
  }
  function finishDrag(event: PointerEvent) {
    if (!gesture || event.pointerId !== gesture.pointerId) return;
    const previous = gesture, plan = dropPlan, outside = dragOutside;
    if (!previous.active) { clearDrag(); return; }
    if (plan && !plan.noOp && !outside) {
      changed(plan.nextLayout);
      if (plan.target.kind === 'into-group' && collapsedGroups.has(plan.target.groupId)) toggleGroup(plan.target.groupId);
      if (plan.target.kind === 'before' || plan.target.kind === 'after') {
        if (plan.target.parent && collapsedGroups.has(plan.target.parent)) toggleGroup(plan.target.parent);
      }
      announceLater(t('announcedDropped', { label: previous.label }));
    } else {
      collapsedGroups = previous.collapsed;
    }
    clearDrag();
    void tick().then(() => {
      const handle = document.getElementById(`menu-row-${encodeURIComponent(previous.key)}-drag`);
      handle?.focus({ preventScroll: true });
      if (keyboardNavigation) handle?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    });
  }

  // --- Keyboard grab-move-drop ---
  function onDragHandleKeydown(event: KeyboardEvent, key: string, label: string) {
    if (saving || renamingGroup) return;
    const isGrabbed = keyboardGrabbed === key;
    if (!isGrabbed) {
      if (event.key === ' ' || event.key === 'Enter') {
        event.preventDefault();
        const isGroup = draft.some(node => node.kind === 'group' && node.id === key);
        keyboardSnapshot = draft;
        keyboardGrabbed = key;
        const hint = isGroup ? t('keyboardGroupHint') : t('keyboardHint');
        keyboardHint = hint;
        announceLater(t('announcedGrabbed', { label, hint }));
      }
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault(); event.stopPropagation();
      const restored = keyboardSnapshot ? menuNodeKey(draft.find(node => menuNodeKey(node) === key) ?? draft[0] ?? { kind: 'page', pageId: '', visible: true }) : key;
      clearKeyboardGrab(true);
      announceLater(t('announcedCancelled'));
      void tick().then(() => document.getElementById(`menu-row-${encodeURIComponent(restored)}-drag`)?.focus({ preventScroll: true }));
      return;
    }
    if (event.key === ' ' || event.key === 'Enter') {
      event.preventDefault();
      clearKeyboardGrab(false);
      announceLater(t('announcedDropped', { label }));
      void tick().then(() => document.getElementById(`menu-row-${encodeURIComponent(key)}-drag`)?.focus({ preventScroll: true }));
      return;
    }
    const move = event.key === 'ArrowUp' ? 'up' : event.key === 'ArrowDown' ? 'down'
      : event.key === 'ArrowRight' ? 'indent' : event.key === 'ArrowLeft' ? 'outdent' : null;
    if (!move) return;
    event.preventDefault();
    const result = stepKeyboardMenuMove(draft, key, move, catalog);
    if (!result.moved) return;
    if (result.parent && collapsedGroups.has(result.parent)) {
      const next = new Set(collapsedGroups); next.delete(result.parent); collapsedGroups = next;
    }
    changed(result.layout);
    const pos = move === 'up' ? '↑' : move === 'down' ? '↓' : move === 'indent' ? '→' : '←';
    announceLater(t('announcedMoved', { label, position: pos }), 120);
    void tick().then(() => {
      const row = document.querySelector<HTMLElement>(`[data-menu-id="${CSS.escape(key)}"]`);
      row?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      document.getElementById(`menu-row-${encodeURIComponent(key)}-drag`)?.focus({ preventScroll: true });
    });
  }
  function onDragHandleBlur(key: string) {
    if (keyboardGrabbed !== key) return;
    // Ignore blur caused by our own focus restoration during a keyboard move.
    queueMicrotask(() => {
      if (keyboardGrabbed !== key) return;
      if (document.activeElement?.id === `menu-row-${encodeURIComponent(key)}-drag`) return;
      clearKeyboardGrab(false);
    });
  }

  // --- Persistence & conflict handling (unchanged contract) ---
  async function reset() {
    const opener = document.getElementById('menus-page-actions');
    if (await confirmAction({ opener, title: t('reset'), message: t('resetWarning'), confirmText: t('reset'), cancelText: t('keepEditing') })) changed(createDefaultMenuLayout(catalog));
  }
  async function discard() {
    if (!dirty || await confirmAction({ title: t('discard'), message: t('leaveWarning'), confirmText: t('discard'), cancelText: t('keepEditing') })) { apply($menus.snapshot); status = ''; }
  }
  async function reread() {
    const opener = document.getElementById('menus-page-actions');
    if (dirty && !await confirmAction({ opener, title: t('reload'), message: t('reloadWarning'), confirmText: t('reload'), cancelText: t('keepEditing') })) return;
    const current = menuSessionGuard();
    saving = true;
    const snapshot = await refreshMenus();
    if (alive && current()) { if (snapshot) { apply(snapshot); status = ''; } else status = 'loadFailed'; saving = false; }
  }
  async function save() {
    if (!base || !dirty || invalidGroup || saving || dragging || keyboardGrabbed !== null || pendingPageAction || renamingGroup || uncertain || conflict || serverChanged || !$menus.available) return;
    const current = menuSessionGuard(), expected = base.revision;
    const submitted = structuredClone($state.snapshot(draft)).map(node => node.kind === 'group' && node.title !== null ? { ...node, title: node.title.trim() } : node);
    saving = true; status = '';
    const settle = (snapshot: MenuSnapshot) => { acceptMenus(snapshot); apply(snapshot); status = 'saved'; };
    try {
      const snapshot = await MenusAPI.save({ expected_revision: expected, layout: submitted });
      if (alive && current()) settle(snapshot);
    } catch (error) {
      if (!alive || !current()) return;
      if (error instanceof ApiError && error.status === 409) { conflict = true; status = 'conflict'; }
      else if (error instanceof ApiError && error.status >= 400 && error.status < 500) status = 'saveFailed';
      else {
        // A lost response may follow a committed write. Read once before allowing another write.
        try {
          const snapshot = await MenusAPI.read();
          if (!alive || !current()) return;
          acceptMenus(snapshot);
          if (sameMenuLayout(snapshot.layout, reconcileMenuLayout(submitted, snapshot.catalog))) settle(snapshot);
          else { conflict = snapshot.revision !== expected; status = conflict ? 'conflict' : 'saveFailed'; }
        } catch { if (alive && current()) { uncertain = true; status = 'saveUncertain'; } }
      }
    } finally { if (alive && current()) saving = false; }
  }

  // --- Derived display values ---
  const showActionBar = $derived(dirty || saving || invalidGroup);
  const canSave = $derived(dirty && !invalidGroup && !saving && !dragging && keyboardGrabbed === null && !pendingPageAction && !renamingGroup && $menus.available && !uncertain && !conflict && !serverChanged);
  const navBadge = $derived(conflict || serverChanged ? { variant: 'standby' as const, label: t('conflictShort') } : !$menus.available ? { variant: 'fault' as const, label: t('loadFailedShort') } : { variant: 'active' as const, label: t('telemetry.ready') });
  const draftBadge = $derived(invalidGroup ? { variant: 'fault' as const, label: t('telemetry.invalidShort') } : dirty ? { variant: 'standby' as const, label: t('telemetry.unsavedShort') } : { variant: 'active' as const, label: t('telemetry.clean') });
  const draftSummary = $derived(invalidGroup ? t('groupNameRequired') : conflict || uncertain ? t('conflict') : serverChanged ? t('conflict') : dirty ? t('unsaved') : t('previewHelp'));
  const alertMessage = $derived(status && status !== 'conflict' && !serverChanged ? t(status) : !$menus.available ? t('loadFailed') : (serverChanged || conflict) && dirty ? t('conflict') : '');
  const alertTone = $derived(status === 'saved' && !invalidGroup ? 'success' as const : status === 'conflict' || conflict || serverChanged || uncertain || !$menus.available ? 'warn' as const : 'info' as const);
  const dropLabel = $derived(dropPlan ? dropPlan.target.kind === 'into-group'
    ? t('dropIntoGroup', { group: groups.find(item => item.id === dropPlan.target.groupId)?.label ?? '' })
    : dropPlan.target.parent
      ? t('dropInGroup', { group: groups.find(item => item.id === dropPlan.target.parent)?.label ?? '' })
      : t('dropRoot') : '');
  const activeDragNode = $derived(gesture ? draft.flatMap(node => node.kind === 'group' ? [node, ...node.children] : [node]).find(node => menuNodeKey(node) === gesture.key) : undefined);
</script>

<svelte:window onpointerdown={() => keyboardNavigation = false} onpointermove={moveDrag} onpointerup={finishDrag} onpointercancel={cancelDrag} onblur={cancelDrag}
  onkeydown={event => { if (event.key === 'Tab') keyboardNavigation = true; if (event.key === 'Escape' && !keyboardGrabbed) cancelDrag(); }} />
{#if !$isLoading}
<div class={`nx-page space-y-5 py-5 ${showActionBar ? 'pb-24' : 'pb-8'}`} data-testid="page-menus">
  <header class="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
    <div class="flex min-w-0 items-center gap-3">
      <span class="nx-stripe shrink-0" aria-hidden="true"></span>
      <div class="min-w-0 space-y-1">
        <p class="nx-label">// {$_('header.management')}</p>
        <h1 class="nx-display text-xl text-zinc-50 tracking-[0.02em]">{$_('nav.menus')}</h1>
        <p class="text-sm text-zinc-400">{t('subtitle')}</p>
      </div>
    </div>
    <div class="flex shrink-0 flex-wrap items-center gap-2">
      <Button id="menus-add-group" variant="secondary" disabled={saving} onclick={addGroup} data-testid="menus-add-group">
        <FolderPlus class="h-3.5 w-3.5" aria-hidden="true" />{t('addGroup')}
      </Button>
      <Button id="menus-preview" variant="ghost" class="xl:hidden" onclick={() => previewOpen = true}>
        <Eye class="h-3.5 w-3.5" aria-hidden="true" />{t('preview')}
      </Button>
      <DropdownMenu.Root bind:open={pageActionsOpen} closeFocus={() => pendingPageAction || $confirmation || catalogOpen ? null : document.getElementById('menus-page-actions')}>
        <DropdownMenu.Trigger id="menus-page-actions" disabled={saving} aria-label={t('pageActions')} title={t('pageActions')}
          class={buttonVariants({ variant: 'secondary', size: 'icon' })}>
          <Ellipsis class="h-4 w-4" aria-hidden="true" />
        </DropdownMenu.Trigger>
        <DropdownMenu.Content align="end" class="z-[60] w-56 border-carbon-600 bg-carbon-900 p-1.5 text-zinc-200 shadow-industrial-lg">
          <div use:pageActionLifecycle>
            <DropdownMenu.Item class="min-h-control-touch gap-2 px-3" onclick={() => pendingPageAction = () => void reread()}>
              <RefreshCw class="h-3.5 w-3.5" aria-hidden="true" />{t('reload')}
            </DropdownMenu.Item>
            <DropdownMenu.Item class="min-h-control-touch gap-2 px-3" onclick={() => pendingPageAction = () => void reset()}>
              <RotateCcw class="h-3.5 w-3.5" aria-hidden="true" />{t('reset')}
            </DropdownMenu.Item>
            <DropdownMenu.Separator class="my-1 bg-carbon-700/70" />
            <DropdownMenu.Item class="min-h-control-touch gap-2 px-3" onclick={() => pendingPageAction = () => { catalogOpener = document.getElementById('menus-page-actions'); catalogOpen = true; }}>
              <BookOpen class="h-3.5 w-3.5" aria-hidden="true" />{t('catalog')}
            </DropdownMenu.Item>
          </div>
        </DropdownMenu.Content>
      </DropdownMenu.Root>
    </div>
  </header>

  <section class="grid grid-cols-2 divide-y divide-carbon-600 border border-carbon-600 bg-carbon-900 lg:grid-cols-4 lg:divide-x lg:divide-y-0" aria-label={t('telemetry.status')} data-testid="menus-telemetry">
    <div class="flex flex-col justify-between gap-1.5 px-4 py-3 max-lg:border-r max-lg:border-carbon-600" data-testid="menus-nav-status">
      <div class="flex items-center justify-between gap-2">
        <span class="nx-label">// {t('telemetry.status')}</span>
        <span class="font-mono text-2xs text-zinc-500">{t('telemetry.revision', { revision: base?.revision ?? 0 })}</span>
      </div>
      <StatusBadge variant={navBadge.variant} dot class="self-start">{navBadge.label}</StatusBadge>
    </div>
    <div class="flex flex-col justify-between gap-1.5 px-4 py-3 max-lg:border-b max-lg:border-carbon-600" data-testid="menus-top-entries">
      <span class="nx-label">// {t('telemetry.topEntries')}</span>
      <div class="flex items-baseline gap-2">
        <span class="font-mono text-xl font-semibold leading-none text-zinc-100" data-testid="menus-top-count">{metrics.topEntries}</span>
        <span class="font-mono text-2xs text-zinc-500">{t('telemetry.topEntriesSummary', { groups: metrics.visibleGroups, pages: metrics.visibleTopPages })}</span>
      </div>
    </div>
    <div class="flex flex-col justify-between gap-1.5 px-4 py-3 max-lg:border-r max-lg:border-carbon-600" data-testid="menus-visible-pages">
      <span class="nx-label">// {t('telemetry.visiblePages')}</span>
      <div class="flex items-baseline gap-2">
        <span class="font-mono text-xl font-semibold leading-none text-zinc-100">{metrics.visiblePages}<span class="text-sm font-normal text-zinc-500">/{metrics.totalAvailablePages}</span></span>
        <span class="font-mono text-2xs text-zinc-500">{metrics.hiddenPages ? t('telemetry.hiddenSummary', { count: metrics.hiddenPages }) : t('telemetry.allVisible')}</span>
      </div>
    </div>
    <div class="flex flex-col justify-between gap-1.5 px-4 py-3" data-testid="menus-draft-state">
      <span class="nx-label">// {t('telemetry.draftState')}</span>
      <StatusBadge variant={draftBadge.variant} dot class="self-start">{draftBadge.label}</StatusBadge>
    </div>
  </section>

  {#if alertMessage}
    <div role="status" data-testid="menus-status">
      <SystemAlertBar tone={alertTone} title={alertMessage}>
        <div slot="action">
          {#if !$menus.available || status === 'conflict' || status === 'saveUncertain' || conflict || serverChanged}
            <Button variant="outline" size="sm" disabled={saving} onclick={() => void reread()}><RefreshCw class="h-3.5 w-3.5" aria-hidden="true" />{t('reload')}</Button>
          {/if}
        </div>
      </SystemAlertBar>
    </div>
  {/if}

  <div class="grid grid-cols-1 gap-5 xl:grid-cols-[minmax(0,1fr)_22rem]"
    style={gesture?.active ? `--drop-x:${Math.round(gesture.x)}px;--drop-y:${Math.round(gesture.y)}px` : undefined}>
    <PanelCard title={t('layout')} flush corners={false} data-testid="menus-layout-panel">
      <div slot="actions" class="flex items-center gap-1">
        <Button variant="ghost" size="sm" disabled={saving} onclick={expandAll}>{t('expandAll')}</Button>
        <Button variant="ghost" size="sm" disabled={saving} onclick={collapseAll}>{t('collapseAll')}</Button>
      </div>
      <div class="flex items-start gap-2 border-b border-carbon-600 bg-carbon-950/40 px-3 py-2 text-xs text-zinc-400 sm:items-center">
        <ChevronsUpDown class="mt-0.5 h-3.5 w-3.5 shrink-0 text-nexus-400 sm:mt-0" aria-hidden="true" />
        <p class="max-w-3xl">{t('dragHint')}</p>
      </div>
      <fieldset disabled={saving} class="min-w-0">
        <div role="list" aria-label={t('layout')} data-testid="menu-layout-tree" class={gesture?.active ? 'select-none' : ''}>
          {#each editorLayout as node, index (menuNodeKey(node))}
            {@const nodeKey = menuNodeKey(node)}
            {@const isGroup = node.kind === 'group'}
            {@const isCollapsed = isGroup && collapsedGroups.has(node.id)}
            <div role="listitem" data-menu-block={nodeKey} data-menu-parent="" data-kind={isGroup ? 'group' : 'page'}
              data-collapsed={isCollapsed ? 'true' : 'false'} data-child-count={isGroup ? node.children.length : 0}
              class={`min-w-0 border-b border-carbon-600 last:border-b-0 transition-colors ${dragging === nodeKey ? 'opacity-35' : ''} ${isGroup && dropInside === node.id ? 'ring-2 ring-inset ring-nexus-500' : ''}`}>
              <MenuEditorRow {node} page={node.kind === 'page' ? catalog.find(page => page.id === node.pageId) : undefined} label={groupLabel(node)} {groups}
                first={index === 0} last={index === editorLayout.length - 1} disabled={saving} {keyboardNavigation}
                keyboardGrabbed={keyboardGrabbed === nodeKey}
                collapsed={isCollapsed} renaming={isGroup && renamingGroup === node.id} error={isGroup ? groupErrors.get(node.id) : undefined}
                onToggle={() => { if (isGroup) toggleGroup(node.id); }} onRename={() => { if (isGroup) renamingGroup = node.id; }} onRenameEnd={() => renamingGroup = null}
                onChange={replacement => update(nodeKey, replacement)} onMove={direction => changed(reorderMenuNodes(draft, nodeKey, direction, null, catalog))}
                onTarget={target => { if (node.kind === 'page') movePage(node.pageId, target); }} onIcon={event => selectIcon(nodeKey, event)}
                onDissolve={() => { if (isGroup) changed(dissolveMenuGroup(draft, node.id)); }}
                onDragStart={(event, handle) => startDrag(event, nodeKey, handle)}
                onDragHandleKeydown={event => onDragHandleKeydown(event, nodeKey, groupLabel(node))}
                onDragHandleBlur={() => onDragHandleBlur(nodeKey)}
                dragging={dragging === nodeKey} dropInside={isGroup && dropInside === node.id} />
              {#if node.kind === 'group'}
                <div id={`menu-row-${encodeURIComponent(node.id)}-children`} data-menu-children hidden={collapsedGroups.has(node.id)}
                  class={`border-t border-carbon-600/70 bg-carbon-950/35 transition-colors ${dropInside === node.id ? 'bg-nexus-500/10' : ''}`}>
                  {#if !collapsedGroups.has(node.id)}
                    <div class="ml-4 border-l border-carbon-600 sm:ml-6" role="list" aria-label={groupLabel(node)}>
                      {#each node.children as child, childIndex (child.pageId)}
                        {@const childKey = child.pageId}
                        <div role="listitem" data-menu-block={childKey} data-menu-parent={node.id} data-kind="page"
                          class={`border-b border-carbon-600/50 last:border-b-0 transition-colors ${dragging === childKey ? 'opacity-35' : ''}`}>
                          <MenuEditorRow node={child} page={catalog.find(page => page.id === child.pageId)} label={groupLabel(child)} {groups} group={node.id}
                            first={childIndex === 0} last={childIndex === node.children.length - 1} disabled={saving} {keyboardNavigation}
                            keyboardGrabbed={keyboardGrabbed === childKey} parentHidden={!node.visible}
                            onChange={replacement => update(childKey, replacement)} onMove={direction => changed(reorderMenuNodes(draft, childKey, direction, node.id, catalog))}
                            onTarget={target => movePage(child.pageId, target)} onIcon={event => selectIcon(childKey, event)}
                            onDragStart={(event, handle) => startDrag(event, childKey, handle)}
                            onDragHandleKeydown={event => onDragHandleKeydown(event, childKey, groupLabel(child))}
                            onDragHandleBlur={() => onDragHandleBlur(childKey)}
                            dragging={dragging === childKey} />
                        </div>
                      {/each}
                      {#if !node.children.length}
                        <div class={`flex items-center gap-2 border border-dashed px-3 py-3 font-mono text-xs ${dropInside === node.id ? 'border-nexus-500 text-nexus-300' : 'border-carbon-600 text-zinc-500'}`}>
                          <span>{t('emptyGroup')}</span>
                          <span class="text-zinc-600">·</span>
                          <span>{t('emptyDropHint')}</span>
                        </div>
                      {/if}
                    </div>
                  {/if}
                </div>
              {/if}
            </div>
          {/each}
        </div>
      </fieldset>
    </PanelCard>

    <div class="space-y-4 xl:sticky xl:top-[64px] xl:self-start">
      <PanelCard title={t('preview')} tag={t('livePreview')} corners={false} data-testid="menus-preview-panel">
        <div class="space-y-4">
          <div class="space-y-1.5">
            <p class="nx-label">// {t('topBarPreview')}</p>
            <div class="flex flex-wrap gap-1 border border-carbon-600 bg-carbon-950 p-1.5" data-testid="menu-preview-bar">
              {#each preview as entry (entry.id)}
                {#if entry.kind === 'page'}
                  <span class={`inline-flex items-center gap-1.5 border px-2 py-1 font-mono text-2xs uppercase tracking-command ${entry.active ? 'border-nexus-500 bg-nexus-500/10 text-nexus-300' : 'border-carbon-700 bg-carbon-900 text-zinc-300'}`}>
                    <MenuIcon icon={entry.icon} /><span class="max-w-[8rem] truncate">{entry.label}</span>
                  </span>
                {:else}
                  <button type="button" aria-expanded={previewExpanded === entry.id} onclick={() => previewExpanded = previewExpanded === entry.id ? null : entry.id}
                    class={`inline-flex items-center gap-1 border px-2 py-1 font-mono text-2xs uppercase tracking-command transition-colors ${entry.active || previewExpanded === entry.id ? 'border-nexus-500 bg-nexus-500/10 text-nexus-300' : 'border-carbon-700 bg-carbon-900 text-zinc-300 hover:border-carbon-500'}`}>
                    <MenuIcon icon={entry.icon} /><span class="max-w-[8rem] truncate">{entry.label}</span>
                    <span class="text-zinc-500">{entry.children.length}</span>
                  </button>
                {/if}
              {/each}
              {#if !preview.length}<span class="px-1 py-0.5 font-mono text-2xs uppercase tracking-command text-zinc-500">{t('emptyPreview')}</span>{/if}
            </div>
            {#each previewItems as entry (entry.id)}
              {#if previewExpanded === entry.id && entry.kind === 'group'}
                <div class="border border-t-0 border-carbon-600 bg-carbon-900 p-1.5">
                  <ul class="space-y-0.5">
                    {#each entry.children as child (child.id)}
                      <li class="flex items-center gap-2 px-2 py-1 font-mono text-xs text-zinc-200"><MenuIcon icon={child.icon} /><span class="min-w-0 break-words [overflow-wrap:anywhere]">{child.label}</span></li>
                    {/each}
                  </ul>
                </div>
              {/if}
            {/each}
          </div>
          <div class="space-y-1.5 border-t border-carbon-600 pt-3">
            <p class="nx-label">// {t('treePreview')}</p>
            <MenuTree items={preview} />
          </div>
        </div>
        <div slot="foot" class="flex items-center justify-between gap-2">
          <span class="font-mono text-2xs uppercase tracking-command text-zinc-500">{availableCatalog.length} {t('catalog')}</span>
          <Button id="menus-catalog-open" variant="ghost" size="sm" onclick={() => { catalogOpener = document.getElementById('menus-catalog-open') ?? document.getElementById('menus-preview'); catalogOpen = true; }}>
            <BookOpen class="h-3.5 w-3.5" aria-hidden="true" />{t('catalog')}
          </Button>
        </div>
      </PanelCard>
    </div>
  </div>

  {#if showActionBar}
    <div class="fixed inset-x-0 bottom-0 z-40 border-t border-carbon-600 bg-carbon-950/95 backdrop-blur-sm" data-testid="menus-action-bar">
      <div class="nx-page flex flex-wrap items-center justify-between gap-3 py-2.5">
        <div class="flex min-w-0 items-center gap-2.5">
          <StatusBadge variant={draftBadge.variant} dot>{draftBadge.label}</StatusBadge>
          <span class="min-w-0 truncate text-xs text-zinc-400">{draftSummary}</span>
        </div>
        <div class="flex shrink-0 items-center gap-2">
          <Button variant="ghost" disabled={saving} onclick={() => void discard()}><Undo2 class="h-3.5 w-3.5" aria-hidden="true" />{t('discard')}</Button>
          <Button disabled={!canSave} onclick={() => void save()} data-testid="menus-save"><Save class="h-3.5 w-3.5" aria-hidden="true" />{saving ? t('saving') : t('save')}</Button>
        </div>
      </div>
    </div>
  {/if}
</div>
{/if}

{#if gesture?.active}
  <!-- Floating drag card following the pointer -->
  <div aria-hidden="true" data-testid="menu-drag-preview"
    class={`pointer-events-none fixed z-[250] flex flex-col gap-1 border bg-carbon-900 px-3 py-2 text-sm shadow-industrial-lg ${dragOutside ? 'border-zinc-500 text-zinc-400' : 'border-nexus-500 text-zinc-100'}`}
    style={`left:${Math.max(8, Math.min(gesture.x - gesture.offsetX, innerWidth - gesture.width - 8))}px;top:${Math.max(8, Math.min(gesture.y - gesture.offsetY, innerHeight - 64))}px;width:${gesture.width}px`}>
    <div class="flex min-w-0 items-center gap-2">
      <MenuIcon icon={gesture.icon} />
      <span class="min-w-0 truncate font-mono text-xs font-semibold">{gesture.label}</span>
      {#if activeDragNode?.kind === 'group'}<span class="ml-auto shrink-0 font-mono text-2xs uppercase tracking-command text-zinc-400">{activeDragNode.children.length}</span>{/if}
    </div>
    <div class={`font-mono text-2xs uppercase tracking-command ${dragOutside ? 'text-amber-400' : dropPlan?.noOp ? 'text-zinc-400' : 'text-nexus-300'}`}>
      {dragOutside ? t('dropCancel') : dropPlan?.noOp ? t('dropNoOp') : dropLabel}
    </div>
  </div>
{/if}

{#if gesture?.active && dropPlan && !dropPlan.noOp && dropPlan.target.kind !== 'into-group'}
  {@const treeEl = document.querySelector<HTMLElement>('[data-testid="menu-layout-tree"]')}
  {@const treeRect = treeEl?.getBoundingClientRect()}
  {@const targetRow = document.querySelector<HTMLElement>(`[data-menu-block="${CSS.escape(dropPlan.target.targetKey)}"]`)}
  {@const rowRect = targetRow?.getBoundingClientRect()}
  {#if treeRect && rowRect}
    <div aria-hidden="true" data-testid="menu-drop-indicator"
      class="pointer-events-none fixed z-[240] h-[2px] bg-nexus-500 shadow-glow-orange"
      style={`left:${dropPlan.target.indent === 'root' ? treeRect.left : treeRect.left + 24}px;top:${dropPlan.target.lineY - 1}px;width:${(dropPlan.target.indent === 'root' ? treeRect.width : treeRect.width - 24)}px`}>
      <span class="absolute -left-[3px] -top-[2px] h-[6px] w-[6px] bg-nexus-500"></span>
      <span class="absolute right-2 -top-[10px] border border-nexus-500 bg-carbon-950 px-1.5 font-mono text-2xs uppercase tracking-command text-nexus-300">{dropLabel}</span>
    </div>
  {/if}
{/if}

<div class="sr-only" role="status" aria-live="polite" aria-atomic="true" data-testid="menus-live-region">{announcement}</div>

<IconPicker bind:open={pickerOpen} value={targetNode?.icon} defaultIcon={targetDefault} onSelect={iconChosen} returnFocus={iconOpener} />
<IndustrialDialog bind:open={previewOpen} title={t('preview')} description={t('previewHelp')} closeLabel={t('close')} returnFocus={document.getElementById('menus-preview')} width="30rem" scrollBody>
  {#snippet body()}
    <MenuTree items={preview} />
  {/snippet}
</IndustrialDialog>
<IndustrialDialog bind:open={catalogOpen} title={t('catalog')} description={t('catalogHelp')} closeLabel={t('close')} returnFocus={catalogOpener} width="32rem" scrollBody>
  {#snippet body()}
    <ul class="divide-y divide-carbon-600">
      {#each availableCatalog as page (page.id)}
        <li class="flex min-w-0 items-center gap-3 py-2 text-sm">
          <MenuIcon icon={page.defaultIcon} />
          <div class="min-w-0">
            <p class="break-words text-zinc-200">{pageLabel(page)}</p>
            <p class="text-xs text-zinc-500">{page.source === 'plugin' ? `${t('plugin')} · ${page.pluginName}` : t('builtin')}</p>
          </div>
        </li>
      {/each}
    </ul>
  {/snippet}
</IndustrialDialog>
