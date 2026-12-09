import { expect, test } from 'bun:test';
import { BUILTIN_CARDS, parseLayout, templateLayout } from '../../../src/components/dashboard/layout';

const pluginCards = [
  ['llm-tps', 'llm-tps-overview'],
  ['token-stats', 'token-stats-overview'],
  ['chatgpt-oauth', 'chatgpt-quota-usage'],
  ['token-stats', 'token-stats-time'],
  ['llm-tps', 'llm-tps-endpoints'],
  ['llm-tps', 'llm-tps-models'],
].map(([pluginName, title]) => ({ id: `plugin:native:${pluginName}:${title}`, title, group: 'plugin' as const,
  pluginName, description: '', tag: '', w: 12, h: 4 }));

const [speed, overview, quota, time, endpoints, models] = pluginCards.map(card => card.id);

test('places topology on the second row of the API gateway template', () => {
  expect(BUILTIN_CARDS.find(definition => definition.id === 'health.topology')).toMatchObject({ w: 30, h: 10 });
  const layout = templateLayout('api');
  expect(layout.cards.map(({ id, x, y, w, h }) => [id, x, y, w, h])).toEqual([
    ['kpi.requests', 0, 0, 6, 4], ['kpi.rpm', 6, 0, 6, 4], ['kpi.success', 12, 0, 6, 4],
    ['kpi.latency', 18, 0, 6, 4], ['kpi.cluster', 24, 0, 6, 4],
    ['health.topology', 0, 4, 30, 10],
    ['chart.requests', 0, 14, 15, 8], ['chart.latency', 15, 14, 15, 8],
    ['health.services', 0, 22, 15, 12], ['health.routes', 15, 22, 15, 12],
    ['chart.failures', 0, 34, 30, 8],
  ]);
  expect(layout.mobile.map(card => card.id)).toEqual(layout.cards.map(card => card.id));
  expect(parseLayout(layout)).toEqual(layout);
});

test('places all available LLM gateway cards in reading order', () => {
  const layout = templateLayout('llm', pluginCards);
  expect(layout.cards.map(({ id, x, y, w, h }) => [id, x, y, w, h])).toEqual([
    ['kpi.rpm', 0, 0, 6, 4], ['kpi.success', 6, 0, 6, 4], [speed, 12, 0, 6, 4], [overview, 18, 0, 12, 4],
    [quota, 0, 4, 10, 6], [time, 10, 4, 20, 6], ['health.topology', 0, 10, 30, 13],
    [endpoints, 0, 23, 10, 8], ['chart.requests', 10, 23, 10, 8], ['chart.latency', 20, 23, 10, 8],
    [models, 0, 31, 10, 8], ['chart.success', 10, 31, 10, 8], ['chart.errors', 20, 31, 10, 8],
    ['health.services', 0, 39, 10, 8], ['chart.upstreams', 10, 39, 10, 8], ['chart.status', 20, 39, 10, 8],
  ]);
  expect(layout.mobile.map(card => card.id)).toEqual(layout.cards.map(card => card.id));
  expect(parseLayout(layout)).toEqual(layout);
});

test('fills the grid and excludes unavailable cards in partial LLM gateway templates', () => {
  const token = pluginCards.filter(card => card.pluginName === 'token-stats');
  const tps = pluginCards.filter(card => card.pluginName === 'llm-tps');
  const quotas = pluginCards.filter(card => card.pluginName === 'chatgpt-oauth');
  for (const available of [[], token, quotas, tps, [...token, ...tps], tps.slice(1, 2)]) {
    const definitions = pluginCards.map(card => ({ ...card, enabled: available.includes(card) }));
    const layout = templateLayout('llm', definitions);
    expect(parseLayout(layout)).toEqual(layout);
    const ids = layout.cards.map(card => card.id);
    expect(ids.filter(id => id.startsWith('plugin:')).sort()).toEqual(available.map(card => card.id).sort());
    expect(ids.includes('kpi.latency')).toBe(!ids.includes(speed));
    expect(ids.includes('health.routes')).toBe(!ids.includes(endpoints) || !ids.includes(models));
    const bottom = Math.max(...layout.cards.map(({ y, h }) => y + h));
    for (let row = 0; row < bottom; row++) {
      expect(layout.cards.filter(({ y, h }) => row >= y && row < y + h).reduce((sum, card) => sum + card.w, 0)).toBe(30);
    }
  }
});

test('does not insert topology into a saved dashboard layout', () => {
  const saved = { version: 5, cards: [{ id: 'health.routes', x: 0, y: 0, w: 12, h: 6 }], mobile: [{ id: 'health.routes', height: 'tall' }] };
  expect(parseLayout(saved)).toEqual(saved);
});
