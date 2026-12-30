export type CardGroup = 'kpi' | 'trend' | 'upstream' | 'health' | 'plugin';
export type MobileHeight = 'compact' | 'standard' | 'tall';
export interface CardDefinition {
  id: string;
  title: string;
  description: string;
  group: CardGroup;
  tag: string;
  stripe?: 'orange' | 'emerald' | 'red' | 'amber' | 'zinc';
  w: number;
  h: number;
  enabled?: boolean;
  pluginName?: string;
  presentation?: 'kpi';
}
export interface LayoutCard { id: string; x: number; y: number; w: number; h: number; title?: string; pluginName?: string }
export interface DashboardLayout { version: 5; cards: LayoutCard[]; mobile: { id: string; height: MobileHeight }[] }
export const GRID_COLUMNS = 30;
export const LEGACY_LAYOUT_KEY = 'bungee.dashboard.layout.v2';
export const PREVIOUS_LAYOUT_KEY = 'bungee.dashboard.layout.v3';
export const COARSE_LAYOUT_KEY = 'bungee.dashboard.layout.v4';
export const LAYOUT_KEY = 'bungee.dashboard.layout.v5';
export const GRID_ROW_HEIGHT = 37;
export const GRID_MAX_CARD_HEIGHT = 40;
export const GROUPS: CardGroup[] = ['kpi', 'trend', 'upstream', 'health', 'plugin'];
const definitions: [string, string, CardGroup, string, CardDefinition['stripe']?][] = [
  ['kpi.requests', 'dashboard.totalRequests', 'kpi', 'KPI-01'],
  ['kpi.success', 'dashboard.successRate', 'kpi', 'KPI-02'],
  ['kpi.latency', 'dashboard.avgResponseTime', 'kpi', 'KPI-03'],
  ['kpi.cluster', 'dashboard.clusterOverview', 'kpi', 'KPI-04'],
  ['kpi.rpm', 'dashboard.requestsPerMinute', 'kpi', 'KPI-05'],
  ['chart.requests', 'monitoring.charts.requestsTrend', 'trend', 'CH-01'],
  ['chart.latency', 'monitoring.charts.responseTimeTrend', 'trend', 'CH-02'],
  ['chart.success', 'monitoring.charts.successRateTrend', 'trend', 'CH-03', 'emerald'],
  ['chart.errors', 'monitoring.charts.errorsTrend', 'trend', 'CH-04', 'red'],
  ['chart.upstreams', 'dashboard.upstreamDistribution', 'upstream', 'SECTOR-A'],
  ['chart.failures', 'dashboard.upstreamFailures', 'upstream', 'SECTOR-B', 'red'],
  ['chart.status', 'dashboard.upstreamStatusCodes', 'upstream', 'MATRIX'],
  ['health.services', 'dashboard.serviceOverview', 'health', 'HEALTH'],
  ['health.routes', 'dashboard.routeOverview', 'health', 'ROUTES'],
  ['health.topology', 'dashboard.routeTopology', 'health', 'TOPO'],
];
export const BUILTIN_CARDS: CardDefinition[] = definitions.map(([id, title, group, tag, stripe]) => ({
  id, title, group, tag, stripe, description: `dashboardLayout.descriptions.${id.replace('.', '_')}`,
  w: id === 'health.topology' ? GRID_COLUMNS : group === 'kpi' ? 6 : GRID_COLUMNS / 2,
  h: id === 'health.topology' ? 10 : group === 'kpi' ? 4 : 8,
}));
export interface KpiMetric {
  value: string | number | null;
  valueTitle?: string;
  unit: string;
  tone?: 'auto' | 'ok' | 'warn' | 'danger' | 'accent';
  trend?: number | null;
  trendChange?: 'up' | 'down' | 'flat';
  trendLabel?: string;
  trendCaption?: string;
  trendDetail?: string;
  trendTitle?: string;
  trendDirection?: 'up' | 'down';
  stripe?: CardDefinition['stripe'];
}
export const LAYOUT_TEMPLATES = ['api', 'llm'] as const;
export type LayoutTemplate = typeof LAYOUT_TEMPLATES[number];
const KPI_IDS = ['kpi.requests', 'kpi.rpm', 'kpi.success', 'kpi.latency', 'kpi.cluster'];
const LLM_TEMPLATE_PLUGIN_IDS = [
  'plugin:native:llm-tps:llm-tps-overview',
  'plugin:native:token-stats:token-stats-overview',
  'plugin:native:chatgpt-oauth:chatgpt-quota-usage',
  'plugin:native:token-stats:token-stats-time',
  'plugin:native:llm-tps:llm-tps-endpoints',
  'plugin:native:llm-tps:llm-tps-models',
] as const;
export const LLM_TEMPLATE_PLUGIN_COUNT = LLM_TEMPLATE_PLUGIN_IDS.length;

/** Templates are curated starting points; the library still contains every card. */
export function templateLayout(template: LayoutTemplate, plugins: CardDefinition[] = []): DashboardLayout {
  if (template === 'llm') {
    const [tpsOverview, tokenOverview, quota, tokenTime, tpsEndpoints, tpsModels] = LLM_TEMPLATE_PLUGIN_IDS.map(
      id => plugins.find(definition => definition.id === id && definition.enabled !== false),
    );
    const cards: LayoutCard[] = [];
    function add(card: string | CardDefinition, x: number, y: number, w: number, h: number) {
      cards.push(typeof card === 'string' ? { id: card, x, y, w, h }
        : { id: card.id, x, y, w, h, title: card.title, pluginName: card.pluginName });
    }
    const kpiWidth = tokenOverview ? 6 : 10;
    add('kpi.rpm', 0, 0, kpiWidth, 4);
    add('kpi.success', kpiWidth, 0, kpiWidth, 4);
    add(tpsOverview ?? 'kpi.latency', 2 * kpiWidth, 0, kpiWidth, 4);
    if (tokenOverview) add(tokenOverview, 18, 0, 12, 4);
    if (quota) add(quota, 0, 4, tokenTime ? 10 : GRID_COLUMNS, 6);
    if (tokenTime) add(tokenTime, quota ? 10 : 0, 4, quota ? 20 : GRID_COLUMNS, 6);

    const topologyY = quota || tokenTime ? 10 : 4;
    add('health.topology', 0, topologyY, GRID_COLUMNS, 13);
    const gridY = topologyY + 13;
    const left = [tpsEndpoints, tpsModels].filter(card => card !== undefined);
    const leftCards = [...left, 'health.services'];
    if (left.length < 2) leftCards.push('health.routes');
    const leftHeight = 24 / leftCards.length;
    const charts = [
      ['chart.requests', 'chart.latency'],
      ['chart.success', 'chart.errors'],
      ['chart.upstreams', 'chart.status'],
    ];
    leftCards.forEach((card, row) => add(card, 0, gridY + row * leftHeight, 10, leftHeight));
    charts.forEach((pair, row) => pair.forEach((card, column) => add(card, 10 + column * 10, gridY + row * 8, 10, 8)));
    cards.sort((a, b) => a.y - b.y || a.x - b.x);
    return { version: 5, cards, mobile: cards.map(card => ({ id: card.id, height: 'standard' })) };
  }
  const cards: LayoutCard[] = KPI_IDS.map((id, i) => ({ id, x: i * 6, y: 0, w: 6, h: 2 }));
  cards.push(
    { id: 'health.topology', x: 0, y: 2, w: GRID_COLUMNS, h: 5 },
    { id: 'chart.requests', x: 0, y: 7, w: 15, h: 4 }, { id: 'chart.latency', x: 15, y: 7, w: 15, h: 4 },
    { id: 'health.services', x: 0, y: 11, w: 15, h: 6 }, { id: 'health.routes', x: 15, y: 11, w: 15, h: 6 },
    { id: 'chart.failures', x: 0, y: 17, w: GRID_COLUMNS, h: 4 });
  return finerRows(cards);
}
/** Halve the row unit while preserving the templates' physical card geometry. */
function finerRows(cards: LayoutCard[]): DashboardLayout {
  return { version: 5, cards: cards.map(card => ({ ...card, y: card.y * 2, h: card.h * 2 })),
    mobile: cards.map(card => ({ id: card.id, height: 'standard' })) };
}
export function defaultLayout(plugins: CardDefinition[] = []): DashboardLayout { return templateLayout('llm', plugins); }
export function minWidth(definition: CardDefinition): number { return definition.group === 'kpi' || definition.group === 'plugin' ? 6 : 8; }
export function minHeight(definition: CardDefinition): number { return definition.group === 'kpi' || definition.group === 'plugin' ? 4 : 6; }
export function cloneLayout(layout: DashboardLayout): DashboardLayout { return JSON.parse(JSON.stringify(layout)); }
export function layoutSignature(layout: DashboardLayout): string {
  return JSON.stringify({ cards: [...layout.cards].sort((a, b) => a.id.localeCompare(b.id)).map(({ id, x, y, w, h }) => ({ id, x, y, w, h })), mobile: layout.mobile });
}
/** Reject malformed persisted geometry; retain unavailable plugin slots for reactivation. */
export function parseLayout(value: unknown): DashboardLayout {
  if (!value || typeof value !== 'object') throw new Error('Invalid layout');
  const data = value as Omit<DashboardLayout, 'version'> & { version: number };
  const columns = data.version === 2 ? 12 : data.version === 3 ? 15 : GRID_COLUMNS;
  const rowScale = data.version === 5 ? 1 : 2;
  if (![2, 3, 4, 5].includes(data.version) || !Array.isArray(data.cards) || !Array.isArray(data.mobile) || data.cards.length > 200) throw new Error('Invalid schema');
  const ids = new Set<string>();
  for (const card of data.cards) {
    if (!card || typeof card.id !== 'string' || ids.has(card.id)) throw new Error('Invalid card');
    const definition = BUILTIN_CARDS.find(d => d.id === card.id);
    if (!definition && !card.id.startsWith('plugin:')) throw new Error('Unknown card');
    const minimumWidth = definition ? minWidth(definition) : 6;
    if (![card.x, card.y, card.w, card.h].every(Number.isInteger) || card.x < 0 || card.y < 0 || card.y > 4000 / rowScale ||
      card.w < (data.version >= 4 ? minimumWidth : minimumWidth / 2) || card.h < (definition ? minHeight(definition) : 4) / rowScale || card.x + card.w > columns || card.h > GRID_MAX_CARD_HEIGHT / rowScale) throw new Error('Invalid geometry');
    if (card.title !== undefined && typeof card.title !== 'string' || card.pluginName !== undefined && typeof card.pluginName !== 'string') throw new Error('Invalid metadata');
    ids.add(card.id);
  }
  for (let i = 0; i < data.cards.length; i++) for (const other of data.cards.slice(i + 1)) {
    const card = data.cards[i];
    if (card.x < other.x + other.w && card.x + card.w > other.x && card.y < other.y + other.h && card.y + card.h > other.y) throw new Error('Overlapping cards');
  }
  const mobileIds = new Set<string>();
  for (const entry of data.mobile) {
    if (!entry || !ids.has(entry.id) || mobileIds.has(entry.id) || !['compact', 'standard', 'tall'].includes(entry.height)) throw new Error('Invalid mobile layout');
    mobileIds.add(entry.id);
  }
  if (mobileIds.size !== ids.size) throw new Error('Incomplete mobile layout');
  if (data.version !== 5) {
    // Scale shared edges together to preserve adjacency and avoid overlap.
    return migrateTokenStatsLayout({ version: 5, cards: data.cards.map(card => {
      const x = Math.floor(card.x * GRID_COLUMNS / columns);
      return { ...card, x, w: Math.floor((card.x + card.w) * GRID_COLUMNS / columns) - x, y: card.y * 2, h: card.h * 2 };
    }), mobile: data.mobile.map(entry => ({ ...entry })) });
  }
  return migrateTokenStatsLayout(cloneLayout(data as DashboardLayout));
}

/** Replace the removed combined widget once; subsequent user removals remain removed. */
function migrateTokenStatsLayout(layout: DashboardLayout): DashboardLayout {
  const oldId = 'plugin:native:token-stats:token-stats-chart';
  const old = layout.cards.find(card => card.id === oldId);
  if (!old) return layout;
  const timeId = 'plugin:native:token-stats:token-stats-time';
  if (layout.cards.some(card => card.id === timeId)) {
    layout.cards = layout.cards.filter(card => card.id !== oldId);
    layout.mobile = layout.mobile.filter(card => card.id !== oldId);
  } else {
    old.id = timeId; old.title = 'plugins.token-stats.widgets.time.title';
    layout.mobile = layout.mobile.map(entry => entry.id === oldId ? { ...entry, id: timeId } : entry);
  }
  const y = Math.max(0, ...layout.cards.map(card => card.y + card.h));
  const additions = [{
    id: 'plugin:native:token-stats:token-stats-overview', x: 0, y, w: GRID_COLUMNS / 2, h: 4,
    title: 'plugins.token-stats.widgets.overview.title', pluginName: 'token-stats',
  }].filter(card => !layout.cards.some(existing => existing.id === card.id));
  // Stay within persisted layout bounds even for unusual user-created boards.
  if (layout.cards.length + additions.length <= 200 && y <= 4000) {
    layout.cards.push(...additions);
    const position = layout.mobile.findIndex(entry => entry.id === timeId);
    layout.mobile.splice(position < 0 ? layout.mobile.length : position, 0,
      ...additions.map(card => ({ id: card.id, height: 'standard' as const })));
  }
  return layout;
}
