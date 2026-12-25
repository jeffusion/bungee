import { AGY_MODEL_PREFIX, agyBindingId } from '../server/config';
import { isAgyModelIconId } from '../server/icons';

export const AGY_TARGET_PROTOCOLS = {
  chat_completions: 'Chat Completions',
  gemini_generate_content: 'Gemini GenerateContent',
  responses: 'Responses',
} as const;

export const AGY_MODEL_NAME_LIMIT = 512;
export type AgyTargetProtocol = keyof typeof AGY_TARGET_PROTOCOLS;
export type AgyBindingMode = 'add' | 'replace';
export type AgyGatewayTarget = { type: 'route' | 'service'; id: string; label: string };
export type AgyDestination = {
  label?: string;
  model: string;
  provider?: string;
  icon?: string;
  contextWindow?: number;
  orchestratorPlanner?: boolean;
  orchestratorExecutor?: boolean;
  target: Pick<AgyGatewayTarget, 'type' | 'id'> & { protocol?: AgyTargetProtocol };
};
export type AgyModelBinding = AgyDestination & ({ alias: string; source?: never } | { source: string; alias?: never });
export type AgyManualDraft = { model: string; contextWindow?: number };
export type AgyCatalogDraft = AgyManualDraft & { provider?: string; catalogName?: string; catalogContext?: number };
export type AgyBindingRow = {
  id: number;
  mode: AgyBindingMode;
  alias: string;
  aliasCustomized: boolean;
  source: string;
  destination: AgyDestination;
  manual: boolean;
  catalogDraft: AgyCatalogDraft;
  manualDraft: AgyManualDraft;
  catalogName?: string;
  catalogContext?: number;
  savedContext?: number;
  initialSavedLabel?: string;
  labelCustomized: boolean;
  contextCustomized: boolean;
  fromSaved: boolean;
};

type CatalogEntry = { name?: string; contextWindow?: number };

export function isValidContextWindow(value: number | undefined): value is number {
  return value !== undefined && Number.isSafeInteger(value) && value > 0;
}

function bindingIdentity(row: Pick<AgyBindingRow, 'mode' | 'alias' | 'source'>) {
  return row.mode === 'add' ? { alias: row.alias.trim() } : { source: row.source.trim() };
}

export function bindingClientId(row: Pick<AgyBindingRow, 'mode' | 'alias' | 'source'>): string {
  return agyBindingId(bindingIdentity(row));
}

export function contextInAdvanced(row: AgyBindingRow): boolean {
  return !row.manual && (row.catalogContext ?? row.savedContext) !== undefined;
}

function catalogDraftOf(row: AgyBindingRow): AgyCatalogDraft {
  const { provider, model, contextWindow } = row.destination;
  return { provider, model, contextWindow, catalogName: row.catalogName, catalogContext: row.catalogContext };
}

export function createEmptyRow(id: number, mode: AgyBindingMode): AgyBindingRow {
  return {
    id, mode, alias: '', source: '', manual: false,
    destination: { model: '', target: { type: 'route', id: '' } },
    catalogDraft: { model: '' }, manualDraft: { model: '' },
    aliasCustomized: false, labelCustomized: false, contextCustomized: false, fromSaved: false,
  };
}

export function createRowsFromBindings(bindings: readonly AgyModelBinding[], allocateId: () => number): AgyBindingRow[] {
  return bindings.map(({ alias, source, ...destination }) => {
    const mode = source === undefined ? 'add' : 'replace';
    const manual = Boolean(destination.model && !destination.provider);
    const row: AgyBindingRow = {
      ...createEmptyRow(allocateId(), mode), manual, fromSaved: true,
      alias: alias ?? '', source: source ?? '', destination: { ...destination, target: { ...destination.target } },
      aliasCustomized: mode === 'add' && Boolean(alias && alias.trim() !== destination.model.trim()),
      initialSavedLabel: destination.label?.trim() || undefined,
      savedContext: destination.provider && isValidContextWindow(destination.contextWindow) ? destination.contextWindow : undefined,
    };
    if (manual) row.manualDraft = { model: destination.model, contextWindow: destination.contextWindow };
    else row.catalogDraft = catalogDraftOf(row);
    return row;
  });
}

function catalogDefaults(entry?: CatalogEntry) {
  const name = entry?.name?.trim();
  return {
    catalogName: name && name.length <= AGY_MODEL_NAME_LIMIT ? name : undefined,
    catalogContext: isValidContextWindow(entry?.contextWindow) ? entry.contextWindow : undefined,
  };
}

export function hydrateCatalogRow(row: AgyBindingRow, entry: CatalogEntry | undefined): AgyBindingRow {
  if (!entry || row.manual || !row.destination.provider || !row.destination.model) return row;
  const next = { ...row, ...catalogDefaults(entry) };
  next.savedContext = undefined;
  next.contextCustomized = next.destination.contextWindow !== undefined && next.destination.contextWindow !== next.catalogContext;
  const savedLabel = next.destination.label?.trim();
  if (!next.labelCustomized && savedLabel && next.catalogName) {
    if (savedLabel === next.catalogName) next.destination = { ...next.destination, label: undefined };
    else next.labelCustomized = true;
  }
  next.catalogDraft = catalogDraftOf(next);
  return next;
}

export function deriveAlias(rows: readonly AgyBindingRow[], rowId: number, model: string): string {
  const base = model.trim().slice(0, AGY_MODEL_NAME_LIMIT).trimEnd();
  if (!base) return '';
  const aliases = new Set(rows.filter(row => row.id !== rowId && row.mode === 'add').map(row => row.alias.trim()));
  let alias = base;
  for (let index = 2; aliases.has(alias); index++) {
    const suffix = `-${index}`;
    alias = base.slice(0, AGY_MODEL_NAME_LIMIT - suffix.length).trimEnd() + suffix;
  }
  return alias;
}

function updateRow(rows: readonly AgyBindingRow[], rowId: number, update: (row: AgyBindingRow) => AgyBindingRow): AgyBindingRow[] {
  return rows.map(row => row.id === rowId ? update(row) : row);
}

function automaticAlias(rows: readonly AgyBindingRow[], row: AgyBindingRow, model: string): string {
  return row.aliasCustomized || row.mode === 'replace' ? row.alias : deriveAlias(rows, row.id, model);
}

export function changeRowMode(rows: readonly AgyBindingRow[], rowId: number, mode: AgyBindingMode) {
  return updateRow(rows, rowId, row => row.mode === mode ? row : {
    ...row, mode, alias: mode === 'add' && !row.aliasCustomized ? deriveAlias(rows, row.id, row.destination.model) : row.alias,
  });
}

function labelWithoutCatalogDefault(row: AgyBindingRow): string | undefined {
  const label = row.destination.label?.trim();
  return !row.labelCustomized && (label === row.catalogName || label === row.initialSavedLabel) ? undefined : row.destination.label;
}

export function changeCatalogProvider(rows: readonly AgyBindingRow[], rowId: number, provider: string | undefined) {
  return updateRow(rows, rowId, row => row.destination.provider === provider ? row : {
    ...row, alias: automaticAlias(rows, row, ''), catalogName: undefined, catalogContext: undefined, savedContext: undefined,
    contextCustomized: false, catalogDraft: { provider, model: '' },
    destination: { ...row.destination, provider, model: '', label: labelWithoutCatalogDefault(row), contextWindow: undefined },
  });
}

export function changeCatalogModel(rows: readonly AgyBindingRow[], rowId: number, model: string, provider: string | undefined, entry?: CatalogEntry) {
  return updateRow(rows, rowId, row => {
    if (row.destination.model === model && row.destination.provider === provider) return hydrateCatalogRow(row, entry);
    const defaults = catalogDefaults(entry);
    const contextWindow = row.contextCustomized && isValidContextWindow(row.destination.contextWindow)
      ? row.destination.contextWindow : defaults.catalogContext;
    const next: AgyBindingRow = {
      ...row, ...defaults, alias: automaticAlias(rows, row, model), savedContext: undefined,
      contextCustomized: contextWindow !== undefined && contextWindow !== defaults.catalogContext,
      destination: { ...row.destination, provider, model, contextWindow, label: row.labelCustomized ? row.destination.label : undefined },
    };
    return { ...next, catalogDraft: catalogDraftOf(next) };
  });
}

export function changeRowIcon(rows: readonly AgyBindingRow[], rowId: number, icon: string | undefined) {
  return updateRow(rows, rowId, row => ({ ...row, destination: { ...row.destination, icon: icon?.trim() || undefined } }));
}

export function changeManualModel(rows: readonly AgyBindingRow[], rowId: number, model: string) {
  return updateRow(rows, rowId, row => ({
    ...row, alias: automaticAlias(rows, row, model), manualDraft: { ...row.manualDraft, model },
    destination: { ...row.destination, model, provider: undefined },
  }));
}

export function toggleRowManual(rows: readonly AgyBindingRow[], rowId: number, manual: boolean) {
  return updateRow(rows, rowId, row => {
    if (row.manual === manual) return row;
    if (manual) {
      const model = row.manualDraft.model || row.destination.model;
      const contextWindow = row.manualDraft.contextWindow ?? row.destination.contextWindow;
      return {
        ...row, manual, alias: automaticAlias(rows, row, model), catalogDraft: catalogDraftOf(row),
        manualDraft: { model, contextWindow }, catalogName: undefined, catalogContext: undefined, savedContext: undefined,
        contextCustomized: false,
        destination: { ...row.destination, provider: undefined, model, contextWindow, label: labelWithoutCatalogDefault(row) },
      };
    }
    const { provider, model, contextWindow, catalogName, catalogContext } = row.catalogDraft;
    return {
      ...row, manual, alias: automaticAlias(rows, row, model), catalogName, catalogContext,
      contextCustomized: contextWindow !== undefined && contextWindow !== catalogContext,
      manualDraft: { model: row.destination.model, contextWindow: row.destination.contextWindow },
      destination: { ...row.destination, provider, model, contextWindow },
    };
  });
}

export function changeRowSource(rows: readonly AgyBindingRow[], rowId: number, source: string) {
  return updateRow(rows, rowId, row => ({ ...row, source }));
}

export function changeRowAlias(rows: readonly AgyBindingRow[], rowId: number, rawAlias: string) {
  const aliasCustomized = rawAlias.trim().length > 0;
  return updateRow(rows, rowId, row => ({
    ...row, aliasCustomized, alias: aliasCustomized ? rawAlias : deriveAlias(rows, row.id, row.destination.model),
  }));
}

export function changeRowLabel(rows: readonly AgyBindingRow[], rowId: number, label: string) {
  return updateRow(rows, rowId, row => ({
    ...row, labelCustomized: Boolean(label.trim() && label.trim() !== row.catalogName), destination: { ...row.destination, label },
  }));
}

export function changeRowContextWindow(rows: readonly AgyBindingRow[], rowId: number, contextWindow: number | undefined) {
  return updateRow(rows, rowId, row => ({
    ...row, destination: { ...row.destination, contextWindow },
    contextCustomized: contextWindow !== undefined && contextWindow !== (row.catalogContext ?? row.savedContext),
    catalogDraft: row.manual ? row.catalogDraft : { ...row.catalogDraft, contextWindow },
    manualDraft: row.manual ? { ...row.manualDraft, contextWindow } : row.manualDraft,
  }));
}

export function patchRowDestination(rows: readonly AgyBindingRow[], rowId: number, patch: Partial<AgyDestination>) {
  return updateRow(rows, rowId, row => ({ ...row, destination: { ...row.destination, ...patch } }));
}

export function serializeBindings(rows: readonly AgyBindingRow[]): AgyModelBinding[] {
  return rows.map(row => {
    const { label, provider, model, target, contextWindow, orchestratorPlanner, orchestratorExecutor, icon } = row.destination;
    const displayName = label?.trim() || row.catalogName;
    const providerId = row.manual ? undefined : provider?.trim();
    return {
      ...bindingIdentity(row), model: model.trim(), target: { ...target, id: target.id.trim() }, contextWindow,
      ...(displayName ? { label: displayName } : {}), ...(providerId ? { provider: providerId } : {}),
      ...(icon ? { icon } : {}), ...(orchestratorPlanner ? { orchestratorPlanner } : {}), ...(orchestratorExecutor ? { orchestratorExecutor } : {}),
    };
  });
}

export type AgyFieldName = 'source' | 'alias' | 'provider' | 'model' | 'contextWindow' | 'target' | 'protocol' | 'label' | 'icon';
export type AgyFieldErrorKey = 'sourceRequired' | 'sourcePrefixInvalid' | 'aliasInvalid' | 'providerRequired' | 'modelRequired' | 'iconInvalid'
  | 'contextInvalid' | 'targetOnlyRequired' | 'invalidTarget' | 'protocolRequired' | 'labelInvalid' | 'clientIdConflict';
type FieldErrors = Partial<Record<AgyFieldName, AgyFieldErrorKey>>;
export type AgyBindingsValidation = {
  byRowId: Record<number, FieldErrors>;
  advancedErrorRowIds: Set<number>;
  firstError: { rowIndex: number; rowId: number; field: AgyFieldName; key: AgyFieldErrorKey } | null;
};

export function validateBindings(rows: readonly AgyBindingRow[], { targets, targetsLoading, targetsError, catalogReady, excludeRouteId }: {
  targets: readonly AgyGatewayTarget[]; targetsLoading: boolean; targetsError: boolean; catalogReady: boolean; excludeRouteId?: string;
}): AgyBindingsValidation {
  const byRowId: Record<number, FieldErrors> = {};
  const advancedErrorRowIds = new Set<number>();
  const identities = new Map<string, AgyBindingRow[]>();
  for (const row of rows) {
    const { model, provider, contextWindow, target, label } = row.destination;
    const errors: FieldErrors = byRowId[row.id] = {};
    const source = row.source.trim();
    const alias = row.alias.trim();
    if (row.mode === 'replace') {
      if (source.startsWith(AGY_MODEL_PREFIX)) errors.source = 'sourcePrefixInvalid';
      else if (!source || source.length > AGY_MODEL_NAME_LIMIT) errors.source = 'sourceRequired';
    } else if (alias.length > AGY_MODEL_NAME_LIMIT || (model.trim() && !alias)) errors.alias = 'aliasInvalid';
    if (!row.manual && catalogReady && !provider?.trim()) errors.provider = 'providerRequired';
    if (!model.trim() || model.trim().length > AGY_MODEL_NAME_LIMIT) errors.model = 'modelRequired';
    if (!isValidContextWindow(contextWindow)) errors.contextWindow = 'contextInvalid';
    if (excludeRouteId && target.type === 'route' && target.id === excludeRouteId) errors.target = 'invalidTarget';
    else if ((target.type !== 'route' && target.type !== 'service') || !target.id.trim() ||
      (!targetsLoading && !targetsError && !targets.some(candidate => candidate.type === target.type && candidate.id === target.id))) {
      errors.target = 'targetOnlyRequired';
    }
    if (!target.protocol || !Object.hasOwn(AGY_TARGET_PROTOCOLS, target.protocol)) errors.protocol = 'protocolRequired';
    if ((label?.trim().length ?? 0) > AGY_MODEL_NAME_LIMIT) errors.label = 'labelInvalid';
    if (row.destination.icon !== undefined && !isAgyModelIconId(row.destination.icon)) errors.icon = 'iconInvalid';
    const clientId = bindingClientId(row);
    if (clientId && !errors.source && !errors.alias) {
      const group = identities.get(clientId);
      if (group) group.push(row);
      else identities.set(clientId, [row]);
    }
  }
  for (const group of identities.values()) {
    if (group.length > 1) {
      for (const row of group) byRowId[row.id][row.mode === 'add' ? 'alias' : 'source'] = 'clientIdConflict';
    }
  }
  let firstError: AgyBindingsValidation['firstError'] = null;
  for (const [rowIndex, row] of rows.entries()) {
    const errors = byRowId[row.id];
    if (errors.alias || errors.label || errors.icon || (contextInAdvanced(row) && errors.contextWindow)) advancedErrorRowIds.add(row.id);
    const first = Object.entries(errors)[0];
    if (!firstError && first) firstError = { rowIndex, rowId: row.id, field: first[0] as AgyFieldName, key: first[1] };
  }
  return { byRowId, advancedErrorRowIds, firstError };
}

export function buildBindingPreview(row: AgyBindingRow, targets: readonly AgyGatewayTarget[], labels: {
  route: string; service: string; unavailable: string;
}) {
  const { target, model, provider } = row.destination;
  const match = targets.find(candidate => candidate.type === target.type && candidate.id === target.id);
  const targetUnavailable = Boolean(target.id && !match);
  return {
    clientId: bindingClientId(row), model: model.trim(),
    protocolLabel: target.protocol && Object.hasOwn(AGY_TARGET_PROTOCOLS, target.protocol) ? AGY_TARGET_PROTOCOLS[target.protocol] : undefined,
    targetDisplay: target.id ? `${labels[target.type]}: ${match?.label ?? labels.unavailable}` : undefined,
    targetUnavailable, hasCatalogEfforts: Boolean(!row.manual && provider && model.trim()),
  };
}
