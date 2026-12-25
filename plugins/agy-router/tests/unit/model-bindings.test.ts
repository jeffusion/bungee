import { describe, expect, test } from 'bun:test';
import {
  buildBindingPreview, changeCatalogModel, changeCatalogProvider, changeManualModel, changeRowAlias, changeRowContextWindow,
  changeRowIcon, changeRowMode, createEmptyRow, createRowsFromBindings, deriveAlias, hydrateCatalogRow, serializeBindings, toggleRowManual,
  validateBindings, type AgyModelBinding,
} from '../../ui/model-bindings';

const targets = [{ type: 'service', id: 'service-id', label: 'Upstream' }] as const;
const validationContext = { targets, targetsLoading: false, targetsError: false, catalogReady: true };
const target = { type: 'service', id: 'service-id', protocol: 'responses' } as const;
const catalogModel = { alias: 'alpha', provider: 'example', model: 'alpha', contextWindow: 4096, target } satisfies AgyModelBinding;

function rowsFrom(...bindings: AgyModelBinding[]) {
  let id = 0;
  return createRowsFromBindings(bindings, () => id++);
}

describe('AGY model binding drafts', () => {
  test('editing a manual model ID preserves the required context window', () => {
    let rows = rowsFrom({ alias: 'alpha', model: 'alpha', contextWindow: 4096, target });
    rows = changeRowContextWindow(rows, 0, 8192);
    rows = changeManualModel(rows, 0, ' alpha-preview ');
    expect(serializeBindings(rows)).toEqual([{ alias: 'alpha-preview', model: 'alpha-preview', contextWindow: 8192, target }]);
    expect(validateBindings(rows, validationContext).firstError).toBeNull();
  });

  test('switching a hydrated catalog model updates its default name and context but preserves custom values', () => {
    let rows = rowsFrom({ ...catalogModel, label: 'Alpha' }, { ...catalogModel, alias: 'keep', label: 'Custom', contextWindow: 2048 });
    rows = rows.map(row => hydrateCatalogRow(row, { name: 'Alpha', contextWindow: 4096 }));
    expect(serializeBindings(rows).map(row => row.label)).toEqual(['Alpha', 'Custom']);
    rows = changeCatalogModel(rows, 0, 'beta', 'example', { name: 'Beta', contextWindow: 65536 });
    rows = changeCatalogModel(rows, 1, 'beta', 'example', { name: 'Beta', contextWindow: 65536 });
    expect(serializeBindings(rows)).toEqual([
      { alias: 'beta', label: 'Beta', provider: 'example', model: 'beta', contextWindow: 65536, target },
      { alias: 'keep', label: 'Custom', provider: 'example', model: 'beta', contextWindow: 2048, target },
    ]);
  });

  test('catalog and manual mode restore separate drafts and require a provider for a new catalog selection', () => {
    const saved = { ...catalogModel, label: 'Alpha' };
    let rows = rowsFrom(saved);
    rows = rows.map(row => hydrateCatalogRow(row, { name: 'Alpha', contextWindow: 4096 }));
    rows = toggleRowManual(rows, 0, true);
    expect(serializeBindings(rows)).toEqual([{ alias: 'alpha', model: 'alpha', contextWindow: 4096, target }]);
    rows = changeManualModel(rows, 0, 'local');
    rows = changeRowContextWindow(rows, 0, 8192);
    rows = toggleRowManual(rows, 0, false);
    expect(serializeBindings(rows)).toEqual([saved]);
    rows = toggleRowManual(rows, 0, true);
    expect(serializeBindings(rows)).toEqual([{ alias: 'local', model: 'local', contextWindow: 8192, target }]);

    const noCatalogSelection = toggleRowManual(rowsFrom({ alias: 'local', model: 'local', contextWindow: 8192, target }), 0, false);
    expect(validateBindings(noCatalogSelection, validationContext).byRowId[0].provider).toBe('providerRequired');
    expect(serializeBindings(noCatalogSelection)[0].model).toBe('');
  });

  test('ignores inactive aliases and keeps an explicit suffix until it is cleared', () => {
    let rows = [...rowsFrom(catalogModel), createEmptyRow(1, 'add')];
    rows = changeRowMode(rows, 0, 'replace');
    expect(deriveAlias(rows, 1, 'alpha')).toBe('alpha');
    rows = changeRowAlias(rows, 1, ' keep ');
    rows = changeCatalogProvider(rows, 1, 'example');
    rows = changeCatalogModel(rows, 1, 'beta', 'example', { contextWindow: 65536 });
    expect(serializeBindings(rows)[1].alias).toBe('keep');
    rows = changeRowAlias(rows, 1, '');
    expect(serializeBindings(rows)[1].alias).toBe('beta');

    const longId = 'm'.repeat(512);
    expect(deriveAlias(rowsFrom({ ...catalogModel, alias: longId }), 1, longId)).toBe(`${'m'.repeat(510)}-2`);
  });

  test('rejects a saved forwarding route that matches the current entry route', () => {
    const rows = rowsFrom({ ...catalogModel, target: { type: 'route', id: 'entry', protocol: 'responses' } });
    const context = { ...validationContext, targets: [{ type: 'route', id: 'entry', label: '/entry' }] as const };
    expect(validateBindings(rows, context).firstError).toBeNull();
    expect(validateBindings(rows, { ...context, excludeRouteId: 'entry' }).firstError)
      .toMatchObject({ field: 'target', key: 'invalidTarget' });
    expect(validateBindings(rowsFrom(catalogModel), { ...validationContext, excludeRouteId: 'service-id' }).firstError).toBeNull();
  });

  test('supports explicit icons and validates invalid icon values', () => {
    let rows = rowsFrom(catalogModel);
    rows = changeRowIcon(rows, 0, 'openai');
    expect(serializeBindings(rows)[0].icon).toBe('openai');
    rows = changeRowIcon(rows, 0, undefined);
    expect(serializeBindings(rows)[0].icon).toBeUndefined();
    rows = changeRowIcon(rows, 0, 'invalid');
    const result = validateBindings(rows, validationContext);
    expect(result.byRowId[0].icon).toBe('iconInvalid');
    expect(result.advancedErrorRowIds.has(0)).toBe(true);
  });

  test('reports field errors and every duplicated identity without exposing an unavailable target ID', () => {
    const rows = rowsFrom(
      { source: 'agy-ext-alpha', model: 'example', contextWindow: 8192, target: { type: 'route', id: 'internal-route-id' } },
      catalogModel,
      { ...catalogModel, label: 'a'.repeat(513) },
    );
    const result = validateBindings(rows, validationContext);
    expect(result.firstError).toEqual({ rowIndex: 0, rowId: 0, field: 'source', key: 'sourcePrefixInvalid' });
    expect(result.byRowId).toEqual({
      0: { source: 'sourcePrefixInvalid', target: 'targetOnlyRequired', protocol: 'protocolRequired' },
      1: { alias: 'clientIdConflict' },
      2: { alias: 'clientIdConflict', label: 'labelInvalid' },
    });
    expect([...result.advancedErrorRowIds]).toEqual([1, 2]);
    const preview = buildBindingPreview(rows[0], targets, { route: 'Route', service: 'Service', unavailable: 'Unavailable' });
    expect(preview.targetUnavailable).toBe(true);
    expect(preview.targetDisplay).toBe('Route: Unavailable');
  });
});
