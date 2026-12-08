import { expect, test } from 'bun:test';
import { BUILTIN_CARDS, parseLayout, templateLayout } from '../../../src/components/dashboard/layout';

const tokenCards = [
  { id: 'plugin:native:token-stats:token-stats-overview', title: 'Overview' },
  { id: 'plugin:native:token-stats:token-stats-time', title: 'History' },
].map(card => ({ ...card, group: 'plugin' as const, pluginName: 'token-stats', description: '', tag: '', w: 12, h: 4 }));

test('registers the topology card and includes it without overlap in both templates', () => {
  expect(BUILTIN_CARDS.find(definition => definition.id === 'health.topology')).toMatchObject({ w: 30, h: 10 });
  for (const layout of [templateLayout('api'), templateLayout('llm'), templateLayout('llm', tokenCards)]) {
    expect(layout.cards.find(card => card.id === 'health.topology')).toMatchObject({ w: 30, h: 10 });
    expect(parseLayout(layout)).toEqual(layout);
  }
});

test('does not insert topology into a saved dashboard layout', () => {
  const saved = { version: 5, cards: [{ id: 'health.routes', x: 0, y: 0, w: 12, h: 6 }], mobile: [{ id: 'health.routes', height: 'tall' }] };
  expect(parseLayout(saved)).toEqual(saved);
});
