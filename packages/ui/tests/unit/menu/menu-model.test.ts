import { describe, expect, test } from 'bun:test';
import type { MenuLayout, MenuPage } from '@jeffusion/bungee-types';
import { effectiveMenu, resolveMenuDrop, stepKeyboardMenuMove, summarizeMenuMetrics, type MenuTreeRect } from '../../../src/components/domain/menu/menu-model';

const catalog: MenuPage[] = [
  { id: 'builtin:dashboard', label: 'nav.dashboard', href: '/#/', source: 'builtin', defaultIcon: 'lucide:layout-dashboard', available: true },
  { id: 'builtin:routes', label: 'nav.routes', href: '/#/routes', source: 'builtin', defaultIcon: 'lucide:route', available: true },
  { id: 'builtin:services', label: 'nav.services', href: '/#/services', source: 'builtin', defaultIcon: 'lucide:server', available: true },
  { id: 'builtin:configuration', label: 'nav.configuration', href: '/#/config', source: 'builtin', defaultIcon: 'lucide:sliders-horizontal', available: true },
  { id: 'builtin:plugins', label: 'nav.plugins', href: '/#/plugins', source: 'builtin', defaultIcon: 'lucide:blocks', available: true },
  { id: 'builtin:menus', label: 'nav.menus', href: '/#/menus', source: 'builtin', defaultIcon: 'lucide:list-tree', available: true },
  { id: 'plugin:off:page', label: 'Off', href: '/#/off', source: 'plugin', pluginName: 'off', defaultIcon: 'lucide:puzzle', available: false },
];

const baseLayout: MenuLayout = [
  { kind: 'page', pageId: 'builtin:dashboard', visible: true },
  {
    kind: 'group', id: 'group:gateway', title: 'Gateway', visible: true, children: [
      { kind: 'page', pageId: 'builtin:routes', visible: true },
      { kind: 'page', pageId: 'builtin:services', visible: true },
    ],
  },
  { kind: 'page', pageId: 'plugin:off:page', visible: true },
  {
    kind: 'group', id: 'group:system', title: 'System', visible: true, children: [
      { kind: 'page', pageId: 'builtin:configuration', visible: true },
      { kind: 'page', pageId: 'builtin:menus', visible: true },
    ],
  },
];

// Geometry mirroring a 1440px editor: rows 48px tall, group blocks include their children.
const rows: MenuTreeRect[] = [
  { key: 'builtin:dashboard', kind: 'page', parent: null, top: 100, bottom: 148, blockBottom: 148, left: 40, right: 900 },
  { key: 'group:gateway', kind: 'group', parent: null, top: 148, bottom: 196, blockBottom: 292, left: 40, right: 900, collapsed: false, childCount: 2, childLeft: 76 },
  { key: 'builtin:routes', kind: 'page', parent: 'group:gateway', top: 196, bottom: 244, blockBottom: 244, left: 76, right: 900 },
  { key: 'builtin:services', kind: 'page', parent: 'group:gateway', top: 244, bottom: 292, blockBottom: 292, left: 76, right: 900 },
  { key: 'plugin:off:page', kind: 'page', parent: null, top: 292, bottom: 340, blockBottom: 340, left: 40, right: 900 },
  { key: 'group:system', kind: 'group', parent: null, top: 340, bottom: 388, blockBottom: 484, left: 40, right: 900, collapsed: false, childCount: 2, childLeft: 76 },
  { key: 'builtin:configuration', kind: 'page', parent: 'group:system', top: 388, bottom: 436, blockBottom: 436, left: 76, right: 900 },
  { key: 'builtin:menus', kind: 'page', parent: 'group:system', top: 436, bottom: 484, blockBottom: 484, left: 76, right: 900 },
];
const treeRect = { top: 100, bottom: 484, left: 40, right: 900 };

describe('resolveMenuDrop', () => {
  test('moves a group across another expanded group using whole-block midpoints', () => {
    const plan = resolveMenuDrop({ layout: baseLayout, draggedKey: 'group:gateway', draggedIsGroup: true, pointerX: 200, pointerY: 450, treeRect, rows });
    expect(plan).not.toBeNull();
    expect(plan!.target).toMatchObject({ kind: 'after', parent: null, targetKey: 'group:system', indent: 'root', lineY: 484 });
    expect(plan!.noOp).toBe(false);
    expect(plan!.nextLayout.map(node => node.kind === 'group' ? node.id : node.pageId)).toEqual([
      'builtin:dashboard', 'plugin:off:page', 'group:system', 'group:gateway',
    ]);
    // Children stay attached to the moved group.
    const gateway = plan!.nextLayout.find(node => node.kind === 'group' && node.id === 'group:gateway');
    expect(gateway?.kind === 'group' && gateway.children.length).toBe(2);
  });

  test('drops a top-level page into a group header hot zone', () => {
    const plan = resolveMenuDrop({ layout: baseLayout, draggedKey: 'builtin:dashboard', draggedIsGroup: false, pointerX: 200, pointerY: 172, treeRect, rows });
    expect(plan!.target).toEqual({ kind: 'into-group', groupId: 'group:gateway' });
    expect(plan!.noOp).toBe(false);
    const gateway = plan!.nextLayout.find(node => node.kind === 'group' && node.id === 'group:gateway');
    expect(gateway?.kind === 'group' && gateway.children.map(child => child.pageId)).toEqual(['builtin:routes', 'builtin:services', 'builtin:dashboard']);
  });

  test('drops a page into a collapsed group and into an empty group body', () => {
    const collapsedRows = rows.map(row => row.key === 'group:gateway' ? { ...row, collapsed: true, blockBottom: row.bottom } : row);
    const collapsedRect = { ...treeRect, bottom: 340 };
    const collapsed = resolveMenuDrop({ layout: baseLayout, draggedKey: 'builtin:dashboard', draggedIsGroup: false, pointerX: 200, pointerY: 170, treeRect: collapsedRect, rows: collapsedRows });
    expect(collapsed!.target).toEqual({ kind: 'into-group', groupId: 'group:gateway' });
    expect(collapsed!.noOp).toBe(false);

    const emptyLayout: MenuLayout = [
      { kind: 'page', pageId: 'builtin:dashboard', visible: true },
      { kind: 'group', id: 'group:empty', title: 'Empty', visible: true, children: [] },
    ];
    const emptyRows: MenuTreeRect[] = [
      { key: 'builtin:dashboard', kind: 'page', parent: null, top: 100, bottom: 148, blockBottom: 148, left: 40, right: 900 },
      { key: 'group:empty', kind: 'group', parent: null, top: 148, bottom: 196, blockBottom: 260, left: 40, right: 900, collapsed: false, childCount: 0, childLeft: 76 },
    ];
    const emptyPlan = resolveMenuDrop({ layout: emptyLayout, draggedKey: 'builtin:dashboard', draggedIsGroup: false, pointerX: 200, pointerY: 225, treeRect: { top: 100, bottom: 260, left: 40, right: 900 }, rows: emptyRows });
    expect(emptyPlan!.target).toEqual({ kind: 'into-group', groupId: 'group:empty' });
    const empty = emptyPlan!.nextLayout.find(node => node.kind === 'group' && node.id === 'group:empty');
    expect(empty?.kind === 'group' && empty.children.map(child => child.pageId)).toEqual(['builtin:dashboard']);
  });

  test('pulls the last child out to the top level by dragging left or past the block bottom', () => {
    const byX = resolveMenuDrop({ layout: baseLayout, draggedKey: 'builtin:menus', draggedIsGroup: false, pointerX: 50, pointerY: 470, treeRect, rows });
    expect(byX!.target).toMatchObject({ kind: 'after', parent: null, targetKey: 'group:system', indent: 'root', lineY: 484 });
    expect(byX!.noOp).toBe(false);
    expect(byX!.nextLayout.map(node => node.kind === 'group' ? node.id : node.pageId)).toEqual([
      'builtin:dashboard', 'group:gateway', 'plugin:off:page', 'group:system', 'builtin:menus',
    ]);

    const atBottom = resolveMenuDrop({ layout: baseLayout, draggedKey: 'builtin:routes', draggedIsGroup: false, pointerX: 300, pointerY: 484, treeRect, rows });
    expect(atBottom!.target).toMatchObject({ kind: 'after', parent: null, targetKey: 'group:system', indent: 'root' });
    expect(atBottom!.nextLayout[atBottom!.nextLayout.length - 1]).toEqual({ kind: 'page', pageId: 'builtin:routes', visible: true });
  });

  test('treats hovering the owning group header as a no-op', () => {
    const plan = resolveMenuDrop({ layout: baseLayout, draggedKey: 'builtin:routes', draggedIsGroup: false, pointerX: 200, pointerY: 170, treeRect, rows });
    expect(plan!.target).toEqual({ kind: 'into-group', groupId: 'group:gateway' });
    expect(plan!.noOp).toBe(true);
    expect(plan!.nextLayout).toBe(baseLayout);
  });

  test('returns null horizontally far outside the tree and clamps vertically', () => {
    expect(resolveMenuDrop({ layout: baseLayout, draggedKey: 'builtin:dashboard', draggedIsGroup: false, pointerX: -250, pointerY: 200, treeRect, rows })).toBeNull();
    const top = resolveMenuDrop({ layout: baseLayout, draggedKey: 'builtin:menus', draggedIsGroup: false, pointerX: 200, pointerY: -50, treeRect, rows });
    expect(top!.target).toMatchObject({ kind: 'before', parent: null, targetKey: 'builtin:dashboard', lineY: 100 });
    const bottom = resolveMenuDrop({ layout: baseLayout, draggedKey: 'group:gateway', draggedIsGroup: true, pointerX: 200, pointerY: 9999, treeRect, rows });
    expect(bottom!.target).toMatchObject({ kind: 'after', parent: null, targetKey: 'group:system', lineY: 484 });
  });
});

describe('stepKeyboardMenuMove', () => {
  test('reorders siblings, preserving unavailable plugin pages in place', () => {
    const moved = stepKeyboardMenuMove(baseLayout, 'builtin:dashboard', 'down', catalog);
    expect(moved.moved).toBe(true);
    // Unavailable entries are invisible to the step and keep their stored position between siblings.
    expect(moved.layout.map(node => node.kind === 'group' ? node.id : node.pageId)).toEqual([
      'group:gateway', 'plugin:off:page', 'builtin:dashboard', 'group:system',
    ]);

    const child = stepKeyboardMenuMove(baseLayout, 'builtin:routes', 'down', catalog);
    expect(child.moved).toBe(true);
    const gateway = child.layout.find(node => node.kind === 'group' && node.id === 'group:gateway');
    expect(gateway?.kind === 'group' && gateway.children.map(item => item.pageId)).toEqual(['builtin:services', 'builtin:routes']);
    // The hidden/unavailable entry never disappears as a side effect of reordering.
    expect(child.layout.some(node => node.kind === 'page' && node.pageId === 'plugin:off:page')).toBe(true);
  });

  test('moves pages into adjacent groups and back out to the top level', () => {
    const indented = stepKeyboardMenuMove(baseLayout, 'builtin:dashboard', 'indent', catalog);
    expect(indented.moved).toBe(true);
    expect(indented.parent).toBe('group:gateway');
    const gateway = indented.layout.find(node => node.kind === 'group' && node.id === 'group:gateway');
    expect(gateway?.kind === 'group' && gateway.children.map(item => item.pageId)).toContain('builtin:dashboard');

    const outdented = stepKeyboardMenuMove(baseLayout, 'builtin:configuration', 'outdent', catalog);
    expect(outdented.moved).toBe(true);
    expect(outdented.parent).toBeNull();
    expect(outdented.layout.map(node => node.kind === 'group' ? node.id : node.pageId)).toEqual([
      'builtin:dashboard', 'group:gateway', 'plugin:off:page', 'group:system', 'builtin:configuration',
    ]);
  });

  test('refuses to indent or outdent a group', () => {
    expect(stepKeyboardMenuMove(baseLayout, 'group:gateway', 'indent', catalog).moved).toBe(false);
    expect(stepKeyboardMenuMove(baseLayout, 'group:gateway', 'outdent', catalog).moved).toBe(false);
  });
});

describe('summarizeMenuMetrics', () => {
  test('counts visible entries and hidden pages under hidden groups', () => {
    const layout: MenuLayout = [
      { kind: 'page', pageId: 'builtin:dashboard', visible: true },
      {
        kind: 'group', id: 'group:hidden', title: 'Hidden', visible: false, children: [
          { kind: 'page', pageId: 'builtin:routes', visible: true },
          { kind: 'page', pageId: 'builtin:services', visible: false },
        ],
      },
      {
        kind: 'group', id: 'group:visible', title: 'Visible', visible: true, children: [
          { kind: 'page', pageId: 'builtin:configuration', visible: true },
          { kind: 'page', pageId: 'builtin:plugins', visible: false },
        ],
      },
    ];
    const effective = effectiveMenu(layout, catalog, '/', page => page.label, key => key);
    const metrics = summarizeMenuMetrics(layout, catalog, effective);
    expect(metrics).toEqual({
      topEntries: 2, visibleGroups: 1, visibleTopPages: 1,
      totalAvailablePages: 6, visiblePages: 2, hiddenPages: 3,
    });
  });
});
