import { BUILTIN_MENU_PAGES, defaultMenuGroup, type MenuGroupNode, type MenuLayout, type MenuNode, type MenuPage, type MenuPageNode } from '@jeffusion/bungee-types';
import type { Plugin } from '$api/plugins';
export type EffectivePage = { kind: 'page'; id: string; label: string; href: string; icon: string; active: boolean };
export type EffectiveGroup = { kind: 'group'; id: string; label: string; icon: string; active: boolean; children: EffectivePage[] };
export type EffectiveMenu = EffectivePage | EffectiveGroup;
const pluginIcons: Record<string, string> = { shield: 'lucide:shield', bar_chart: 'lucide:chart-no-axes-column', manage_accounts: 'lucide:users-round' };
export function fallbackMenuCatalog(plugins: readonly Plugin[]): MenuPage[] {
  return [...BUILTIN_MENU_PAGES, ...plugins.flatMap(plugin => (plugin.metadata?.contributes?.navigation ?? [])
    .filter((nav, index, entries) => entries.findIndex(item => item.path === nav.path) === index)
    .map(nav => ({ id: `plugin:${encodeURIComponent(plugin.name)}:${encodeURIComponent(nav.path)}`, label: nav.label,
      href: `/#/extensions/${plugin.name}${nav.path}`, source: 'plugin' as const, pluginName: plugin.name,
      defaultIcon: nav.icon?.includes(':') ? nav.icon : pluginIcons[nav.icon ?? ''] ?? 'lucide:puzzle', available: plugin.enabled })))];
}
export function pathMatches(path: string, href: string): boolean {
  const target = href.slice(href.indexOf('#') + 1).split('?')[0].replace(/\/$/, '') || '/';
  return path === target || target !== '/' && path.startsWith(target + '/');
}
export function menuGroupLabel(node: MenuGroupNode, translate: (key: string) => string): string {
  return node.title ?? translate(defaultMenuGroup(node.id)?.label ?? 'header.management');
}
export function effectiveMenu(layout: MenuLayout, catalog: readonly MenuPage[], path: string,
  pageLabel: (page: MenuPage) => string, translate: (key: string) => string): EffectiveMenu[] {
  const pages = new Map(catalog.map(page => [page.id, page]));
  // Resolve overlapping routes against the complete available catalog, including hidden entries.
  const active = catalog.filter(page => page.available && pathMatches(path, page.href)).sort((a, b) => b.href.length - a.href.length)[0]?.id;
  function resolve(node: MenuPageNode): EffectivePage | null {
    const page = pages.get(node.pageId);
    return node.visible && page?.available ? { kind: 'page', id: page.id, label: pageLabel(page), href: page.href,
      icon: node.icon ?? page.defaultIcon, active: page.id === active } : null;
  }
  return layout.flatMap(node => {
    if (!node.visible) return [];
    if (node.kind === 'page') { const page = resolve(node); return page ? [page] : []; }
    const children = node.children.map(resolve).filter((page): page is EffectivePage => page !== null);
    return children.length ? [{ kind: 'group', id: node.id, label: menuGroupLabel(node, translate),
      icon: node.icon ?? defaultMenuGroup(node.id)?.icon ?? 'lucide:folder', active: children.some(page => page.active), children } as EffectiveMenu] : [];
  });
}
export function menuNodeKey(node: MenuNode): string { return node.kind === 'page' ? node.pageId : node.id; }
export function moveMenuPage(layout: MenuLayout, pageId: string, targetGroup: string | null, before?: string): MenuLayout {
  if (pageId === before) return layout;
  let found: MenuPageNode | undefined;
  const root = layout.flatMap(node => {
    if (node.kind === 'page') { if (node.pageId === pageId) { found = node; return []; } return [node]; }
    const children = node.children.filter(child => { if (child.pageId === pageId) { found = child; return false; } return true; });
    return [{ ...node, children } as MenuNode];
  });
  if (!found) return layout;
  if (targetGroup !== null) {
    if (!root.some(node => node.kind === 'group' && node.id === targetGroup)) return layout;
    return root.map(node => node.kind === 'group' && node.id === targetGroup
      ? { ...node, children: insert(node.children, found!, before) } : node);
  }
  return insert(root, found, before);
}
function insert<T extends MenuNode>(nodes: readonly T[], node: T, before?: string): T[] {
  const next = [...nodes], index = before ? next.findIndex(item => menuNodeKey(item) === before) : -1;
  next.splice(index < 0 ? next.length : index, 0, node); return next;
}
export function dissolveMenuGroup(layout: MenuLayout, id: string): MenuLayout {
  return layout.flatMap(node => node.kind === 'group' && node.id === id
    ? node.children.map(child => ({ ...child, visible: node.visible && child.visible })) : [node as MenuNode]);
}
/** Move a page or an entire group to a boundary in the destination list. */
export function moveMenuNode(layout: MenuLayout, key: string, targetGroup: string | null, before?: string): MenuLayout {
  if (key === before) return layout;
  const target = layout.find(node => node.kind === 'group' && node.id === targetGroup);
  const destination = targetGroup === null ? layout : target?.kind === 'group' ? target.children : undefined;
  if (!destination || before && !destination.some(node => menuNodeKey(node) === before)) return layout;
  const group = layout.find(node => node.kind === 'group' && node.id === key);
  if (!group) return moveMenuPage(layout, key, targetGroup, before);
  if (targetGroup !== null) return layout;
  return insert(layout.filter(node => menuNodeKey(node) !== key), group, before);
}
export function editableMenuLayout(layout: MenuLayout, catalog: readonly MenuPage[]): MenuLayout {
  const available = new Set(catalog.filter(page => page.available).map(page => page.id));
  return layout.flatMap(node => node.kind === 'group'
    ? [{ ...node, children: node.children.filter(child => available.has(child.pageId)) } as MenuNode]
    : available.has(node.pageId) ? [node] : []);
}
export function reorderMenuNodes(layout: MenuLayout, key: string, direction: -1 | 1, group: string | null = null, catalog?: readonly MenuPage[]): MenuLayout {
  const visible = catalog ? editableMenuLayout(layout, catalog) : layout;
  const target = visible.find(node => node.kind === 'group' && node.id === group);
  const nodes = group === null ? visible : target?.kind === 'group' ? target.children : undefined;
  if (!nodes) return layout;
  const from = nodes.findIndex(node => menuNodeKey(node) === key), to = from + direction;
  if (from < 0 || to < 0 || to >= nodes.length) return layout;
  return moveMenuNode(layout, key, group, direction === -1 ? menuNodeKey(nodes[to]) : nodes[to + 1] && menuNodeKey(nodes[to + 1]));
}
export const sameMenuLayout = (a: MenuLayout, b: MenuLayout) => JSON.stringify(a) === JSON.stringify(b);

/** Layout geometry of one editor row, measured in viewport pixels. */
export type MenuTreeRect = {
  readonly key: string;
  readonly kind: 'page' | 'group';
  readonly parent: string | null;
  readonly top: number;
  readonly bottom: number;
  /** Bottom edge including the group's rendered children (equals the header band for pages). */
  readonly blockBottom: number;
  readonly left: number;
  readonly right: number;
  readonly collapsed?: boolean;
  readonly childCount?: number;
  readonly childLeft?: number;
};
export type MenuDropTarget =
  | { readonly kind: 'before' | 'after'; readonly parent: string | null; readonly targetKey: string; readonly lineY: number; readonly indent: 'root' | 'child' }
  | { readonly kind: 'into-group'; readonly groupId: string };
export type MenuDropPlan = {
  readonly target: MenuDropTarget;
  readonly nextLayout: MenuLayout;
  /** The drop would leave the layout unchanged: show no insertion line. */
  readonly noOp: boolean;
};

type TreeBounds = { readonly top: number; readonly bottom: number; readonly left: number; readonly right: number };

export function menuNodeParent(layout: MenuLayout, key: string): string | null {
  const owner = layout.find((node): node is MenuGroupNode => node.kind === 'group' && node.children.some(child => child.pageId === key));
  return owner?.id ?? null;
}

function bandAt(rows: readonly MenuTreeRect[], y: number): MenuTreeRect | undefined {
  return rows.find(row => y >= row.top && y <= row.blockBottom)
    ?? [...rows].reverse().find(row => y > row.blockBottom)
    ?? rows[0];
}
function intoGroup(layout: MenuLayout, draggedKey: string, groupId: string): MenuDropPlan {
  // Hovering the owning group's header must not reinsert the page and shuffle its siblings.
  const unchanged = menuNodeParent(layout, draggedKey) === groupId;
  const nextLayout = unchanged ? layout : moveMenuNode(layout, draggedKey, groupId, undefined);
  return { target: { kind: 'into-group', groupId }, nextLayout, noOp: sameMenuLayout(layout, nextLayout) };
}
function insertPlan(layout: MenuLayout, draggedKey: string, target: Extract<MenuDropTarget, { kind: 'before' | 'after' }>, before?: string): MenuDropPlan {
  const nextLayout = moveMenuNode(layout, draggedKey, target.parent, before);
  return { target, nextLayout, noOp: sameMenuLayout(layout, nextLayout) };
}

/**
 * Resolve where a dragged menu entry lands from pointer geometry. Top-level entries
 * (groups include their children) form vertical bands; a page can additionally enter a
 * group body, leave a group towards the tree's bottom edge, or be cancelled by moving
 * too far horizontally.
 */
export function resolveMenuDrop({ layout, draggedKey, draggedIsGroup, pointerX, pointerY, treeRect, rows }: {
  layout: MenuLayout; draggedKey: string; draggedIsGroup: boolean; pointerX: number; pointerY: number;
  treeRect: TreeBounds; rows: readonly MenuTreeRect[];
}): MenuDropPlan | null {
  if (pointerX < treeRect.left - 180 || pointerX > treeRect.right + 180) return null;
  const topRows = rows.filter(row => row.parent === null);
  const lastTop = topRows[topRows.length - 1];
  if (!lastTop) return null;
  const y = Math.min(Math.max(pointerY, treeRect.top), treeRect.bottom);
  if (draggedIsGroup) {
    const hit = topRows.find(row => y < (row.top + row.blockBottom) / 2);
    const target: MenuDropTarget = hit
      ? { kind: 'before', parent: null, targetKey: hit.key, lineY: hit.top, indent: 'root' }
      : { kind: 'after', parent: null, targetKey: lastTop.key, lineY: lastTop.blockBottom, indent: 'root' };
    return insertPlan(layout, draggedKey, target, hit?.key);
  }
  if (y >= treeRect.bottom - 4) {
    return insertPlan(layout, draggedKey,
      { kind: 'after', parent: null, targetKey: lastTop.key, lineY: lastTop.blockBottom, indent: 'root' }, undefined);
  }
  const topHit = bandAt(topRows, y);
  if (!topHit) return null;
  const nextTop = topRows[topRows.indexOf(topHit) + 1];
  const childLeft = topHit.childLeft ?? topHit.left + 36;
  const rootAfter = (): MenuDropTarget => ({ kind: 'after', parent: null, targetKey: topHit.key, lineY: topHit.blockBottom, indent: 'root' });
  const rootBefore = (): MenuDropTarget => ({ kind: 'before', parent: null, targetKey: topHit.key, lineY: topHit.top, indent: 'root' });
  if (topHit.kind === 'page') {
    return y < (topHit.top + topHit.bottom) / 2
      ? insertPlan(layout, draggedKey, rootBefore(), topHit.key)
      : insertPlan(layout, draggedKey, rootAfter(), nextTop?.key);
  }
  const children = rows.filter(row => row.parent === topHit.key);
  const headerHeight = Math.max(1, topHit.bottom - topHit.top);
  const headerFrac = (y - topHit.top) / headerHeight;
  if (headerFrac <= 0.25) return insertPlan(layout, draggedKey, rootBefore(), topHit.key);
  if (y <= topHit.bottom) {
    if (topHit.collapsed && headerFrac >= 0.78) return insertPlan(layout, draggedKey, rootAfter(), nextTop?.key);
    if (!topHit.collapsed && children.length && headerFrac >= 0.78) {
      const first = children[0];
      return insertPlan(layout, draggedKey, { kind: 'before', parent: topHit.key, targetKey: first.key, lineY: first.top, indent: 'child' }, first.key);
    }
    return intoGroup(layout, draggedKey, topHit.key);
  }
  const pullOut = pointerX < childLeft || y >= topHit.blockBottom - 8;
  if (!children.length) {
    return pullOut && y >= topHit.blockBottom - 8
      ? insertPlan(layout, draggedKey, rootAfter(), nextTop?.key)
      : intoGroup(layout, draggedKey, topHit.key);
  }
  const childHit = bandAt(children, y)!;
  const index = children.indexOf(childHit);
  const nextChild = children[index + 1];
  const childMid = (childHit.top + childHit.bottom) / 2;
  if (index === children.length - 1 && y >= childMid) {
    return pullOut
      ? insertPlan(layout, draggedKey, rootAfter(), nextTop?.key)
      : insertPlan(layout, draggedKey, { kind: 'after', parent: topHit.key, targetKey: childHit.key, lineY: childHit.bottom, indent: 'child' }, undefined);
  }
  return y < childMid
    ? insertPlan(layout, draggedKey, { kind: 'before', parent: topHit.key, targetKey: childHit.key, lineY: childHit.top, indent: 'child' }, childHit.key)
    : insertPlan(layout, draggedKey, { kind: 'after', parent: topHit.key, targetKey: childHit.key, lineY: childHit.bottom, indent: 'child' }, nextChild?.key);
}

/** One keyboard step: reorder within the same level, move a page into an adjacent group, or out to the top level. */
export function stepKeyboardMenuMove(layout: MenuLayout, key: string, action: 'up' | 'down' | 'indent' | 'outdent', catalog?: readonly MenuPage[]): { layout: MenuLayout; moved: boolean; parent: string | null } {
  const parent = menuNodeParent(layout, key);
  const isGroup = layout.some(node => node.kind === 'group' && node.id === key);
  if (action === 'up' || action === 'down') {
    const next = reorderMenuNodes(layout, key, action === 'up' ? -1 : 1, parent, catalog);
    return { layout: next, moved: !sameMenuLayout(layout, next), parent };
  }
  if (isGroup) return { layout, moved: false, parent };
  const visible = catalog ? editableMenuLayout(layout, catalog) : layout;
  if (action === 'outdent') {
    if (parent === null) return { layout, moved: false, parent };
    const index = visible.findIndex(node => menuNodeKey(node) === parent);
    const nextTop = visible[index + 1];
    const next = moveMenuPage(layout, key, null, nextTop && menuNodeKey(nextTop));
    return { layout: next, moved: !sameMenuLayout(layout, next), parent: null };
  }
  if (parent !== null) return { layout, moved: false, parent };
  const index = visible.findIndex(node => menuNodeKey(node) === key);
  if (index < 0) return { layout, moved: false, parent };
  const previousGroup = [...visible.slice(0, index)].reverse().find(node => node.kind === 'group');
  const nextGroup = visible.slice(index + 1).find(node => node.kind === 'group');
  const target = previousGroup ?? nextGroup;
  if (!target || target.kind !== 'group') return { layout, moved: false, parent };
  const next = moveMenuPage(layout, key, target.id, undefined);
  return { layout: next, moved: !sameMenuLayout(layout, next), parent: target.id };
}

/** Count entries for the page's telemetry strip. */
export function summarizeMenuMetrics(layout: MenuLayout, catalog: readonly MenuPage[], effective: readonly EffectiveMenu[]): {
  topEntries: number; visibleGroups: number; visibleTopPages: number; totalAvailablePages: number; visiblePages: number; hiddenPages: number;
} {
  const available = new Set(catalog.filter(page => page.available).map(page => page.id));
  let visibleGroups = 0, visibleTopPages = 0, visiblePages = 0, hiddenPages = 0;
  for (const node of layout) {
    if (node.kind === 'group') {
      const pages = node.children.filter(child => available.has(child.pageId));
      if (!node.visible) { hiddenPages += pages.length; continue; }
      if (!pages.length) continue;
      visibleGroups++;
      for (const child of pages) { if (child.visible) visiblePages++; else hiddenPages++; }
    } else if (available.has(node.pageId)) {
      if (node.visible) { visiblePages++; visibleTopPages++; } else hiddenPages++;
    }
  }
  return { topEntries: effective.length, visibleGroups, visibleTopPages, totalAvailablePages: available.size, visiblePages, hiddenPages };
}
