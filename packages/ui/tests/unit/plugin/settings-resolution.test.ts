import { expect, test } from 'bun:test';
import { resolveNativeSettings } from '../../../src/components/native-widgets/settings-resolution';
import type { Plugin } from '$api/plugins';

const basePlugin = (overrides: Partial<Plugin> = {}): Plugin => ({
  name: 'test-plugin',
  enabled: true,
  metadata: { contributes: {} },
  ...overrides,
});

test('native-static plugins without a settings route resolve to no-settings guidance instead of an iframe', () => {
  const redaction = basePlugin({
    name: 'request-body-redaction',
    uiExtensionMode: 'native-static',
    bodyRedaction: true,
  });
  expect(resolveNativeSettings(redaction, '/', {}, {})).toEqual({ kind: 'none' });
  expect(resolveNativeSettings(redaction, '/settings', {}, {})).toEqual({ kind: 'none' });
});

test('custom plugins without a settings contribution or sandbox mode resolve to none', () => {
  const custom = basePlugin({ uiExtensionMode: 'native-static' });
  expect(resolveNativeSettings(custom, '/', {}, {})).toEqual({ kind: 'none' });
});

test('plugins declaring a settings path fall back to sandbox only for sandbox-iframe / unspecified mode', () => {
  const sandbox = basePlugin({
    uiExtensionMode: 'sandbox-iframe',
    metadata: { contributes: { settings: '/settings' } },
  });
  expect(resolveNativeSettings(sandbox, '/settings', {}, {})).toEqual({ kind: 'sandbox' });

  const legacy = basePlugin({ metadata: { ui: { settings: '/settings' } } });
  expect(resolveNativeSettings(legacy, '/settings', {}, {})).toEqual({ kind: 'sandbox' });

  const nativeStatic = basePlugin({
    uiExtensionMode: 'native-static',
    metadata: { contributes: { settings: '/settings' } },
  });
  expect(resolveNativeSettings(nativeStatic, '/settings', {}, {})).toEqual({ kind: 'none' });
});

test('native settings components go through ownership and path checks', () => {
  const native = basePlugin({
    metadata: { contributes: { settings: '/settings', nativeSettingsComponent: 'Widget' } },
  });
  expect(resolveNativeSettings(native, '/settings', { Widget: 'C' }, { Widget: 'test-plugin' }))
    .toEqual({ kind: 'native', component: 'C' });
  expect(resolveNativeSettings({ ...native, enabled: false }, '/settings', { Widget: 'C' }, { Widget: 'test-plugin' }))
    .toEqual({ kind: 'disabled' });
  expect(resolveNativeSettings(native, '/wrong', { Widget: 'C' }, { Widget: 'test-plugin' }).kind).toBe('error');
  expect(resolveNativeSettings(native, '/settings', {}, { Widget: 'test-plugin' }).kind).toBe('error');
  expect(resolveNativeSettings(native, '/settings', { Widget: 'C' }, { Widget: 'other' }).kind).toBe('error');
});
