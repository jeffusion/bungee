import { describe, expect, test } from 'bun:test';
import { AGY_MODEL_ICON_IDS, AGY_MODEL_ICONS, inferAgyModelIcon, isAgyModelIconId, resolveAgyModelIcon } from '../../server/icons';

describe('AGY model icons', () => {
  test('contains distinct valid SVG data URIs and theme variants', () => {
    const uris = new Set<string>();
    const dual = new Set(['openai', 'grok', 'zai', 'qwen', 'kimi']);
    for (const id of AGY_MODEL_ICON_IDS) {
      const { uri, darkUri } = AGY_MODEL_ICONS[id].iconDetails;
      expect(uri.startsWith('data:image/svg+xml;base64,')).toBe(true);
      expect(darkUri.startsWith('data:image/svg+xml;base64,')).toBe(true);
      const svg = atob(uri.split(',')[1]);
      expect(svg).toContain('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">');
      expect(svg).not.toContain('currentColor');
      expect(uris.has(uri)).toBe(false);
      uris.add(uri);
      expect(uri !== darkUri).toBe(dual.has(id));
    }
  });

  test('matches model names, namespaces and provider fallbacks', () => {
    expect(inferAgyModelIcon({ model: 'deepseek-reasoner' })).toBe('deepseek');
    expect(inferAgyModelIcon({ model: 'openrouter/deepseek/custom' })).toBe('deepseek');
    expect(inferAgyModelIcon({ model: 'us.anthropic.claude-3-5-sonnet-20241022-v2:0' })).toBe('claude');
    expect(inferAgyModelIcon({ model: 'ft:gpt-4o:org' })).toBe('openai');
    expect(inferAgyModelIcon({ provider: 'anthropic', model: 'custom' })).toBe('claude');
    expect(inferAgyModelIcon({ provider: 'openrouter', model: 'custom' })).toBeUndefined();
    expect(inferAgyModelIcon({ model: 'toString/unknown', provider: 'constructor' })).toBeUndefined();
    expect(isAgyModelIconId('toString')).toBe(false);
    expect(isAgyModelIconId('constructor')).toBe(false);
    expect(resolveAgyModelIcon({ icon: 'openai', model: 'claude-3' })).toBe('openai');
    expect(resolveAgyModelIcon({ model: 'unknown' })).toBe('gemini');
  });
});
