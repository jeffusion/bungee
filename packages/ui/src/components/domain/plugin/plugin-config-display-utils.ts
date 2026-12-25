import { isRedactionRuleId } from '@jeffusion/bungee-types/redaction';

type ShowIfCondition =
  | {
    field: string;
    value: unknown;
  }
  | {
    all: ShowIfCondition[];
  }
  | {
    any: ShowIfCondition[];
  };

interface SchemaFieldLike {
  name?: unknown;
  showIf?: ShowIfCondition;
}

export function shouldShowField(field: SchemaFieldLike, config: Record<string, unknown>): boolean {
  if (!field.showIf) return true;
  return matchesShowCondition(field.showIf, config);
}

function matchesShowCondition(condition: ShowIfCondition, config: Record<string, unknown>): boolean {
  if ('all' in condition) {
    return condition.all.every(item => matchesShowCondition(item, config));
  }

  if ('any' in condition) {
    return condition.any.some(item => matchesShowCondition(item, config));
  }

  return config[condition.field] === condition.value;
}

export function hasDisplayValue(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === 'string') return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0;
  return true;
}

export function collectSchemaFieldNames(schema: SchemaFieldLike[]): Set<string> {
  return new Set(
    schema
      .map(field => field.name)
      .filter((name): name is string => typeof name === 'string' && name.length > 0)
  );
}

export function shouldRenderFallbackField(
  key: string,
  value: unknown,
  processedFields: Set<string>,
  schemaFieldNames: Set<string>
): boolean {
  return !processedFields.has(key) && hasDisplayValue(value) && !schemaFieldNames.has(key);
}

/** Structured option values must never rely on object-to-string coercion. */
export function displayConfigValue(value: unknown): string {
  return value !== null && typeof value === 'object' ? JSON.stringify(value) : String(value);
}

export interface ConfigDisplayRow {
  tag?: string;
  tagTone?: 'add' | 'replace' | 'neutral';
  primary: string;
  secondary?: string;
  detail?: string;
  badges?: string[];
  iconUri?: string;
}

export interface StructuredDisplayResult {
  count: number;
  rows: ConfigDisplayRow[];
  overflow: number;
}

export const DEFAULT_CONFIG_PREVIEW_LIMIT = 5;

type DisplayTarget = { type: 'route' | 'service'; id: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function buildDisplayRows(value: unknown, limit: number, map: (item: unknown, index: number) => ConfigDisplayRow): StructuredDisplayResult | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  const rows = value.slice(0, limit).map(map);
  return { count: value.length, rows, overflow: Math.max(0, value.length - rows.length) };
}

export function buildAgyModelDisplayRows(value: unknown, {
  resolveClientId, displayTarget, protocolLabel, modeLabel, roleLabels, invalidLabel, resolveIconUri, limit = DEFAULT_CONFIG_PREVIEW_LIMIT,
}: {
  resolveClientId: (binding: { alias?: string; source?: string }) => string;
  displayTarget: (target: DisplayTarget) => string;
  protocolLabel: (protocol: string | undefined) => string;
  modeLabel: (mode: 'add' | 'replace') => string;
  roleLabels: { planner: string; executor: string };
  invalidLabel: string;
  resolveIconUri?: (binding: { icon?: string; provider?: string; model: string }) => string;
  limit?: number;
}): StructuredDisplayResult | null {
  return buildDisplayRows(value, limit, binding => {
    if (!isRecord(binding) || typeof binding.model !== 'string') return { primary: invalidLabel };
    const { alias, source, target, label, contextWindow } = binding;
    if ((typeof alias !== 'string' && typeof source !== 'string') || !isRecord(target)
      || (target.type !== 'route' && target.type !== 'service') || typeof target.id !== 'string') return { primary: invalidLabel };

    const primary = resolveClientId({ alias: typeof alias === 'string' ? alias : undefined, source: typeof source === 'string' ? source : undefined });
    const secondary = typeof label === 'string' ? label.trim() : '';
    const detail = [`→ ${binding.model}`, protocolLabel(typeof target.protocol === 'string' ? target.protocol : undefined), displayTarget({ type: target.type, id: target.id })];
    if (typeof contextWindow === 'number' && Number.isFinite(contextWindow) && contextWindow > 0) detail.push(`${contextWindow.toLocaleString()} tokens`);
    return {
      tag: modeLabel(typeof source === 'string' ? 'replace' : 'add'),
      tagTone: typeof source === 'string' ? 'replace' : 'add',
      primary,
      secondary: secondary && secondary !== primary ? secondary : undefined,
      detail: detail.filter(Boolean).join(' · '),
      ...(resolveIconUri ? { iconUri: resolveIconUri({ icon: typeof binding.icon === 'string' ? binding.icon : undefined, provider: typeof binding.provider === 'string' ? binding.provider : undefined, model: binding.model }) } : {}),
      badges: [
        ...(binding.orchestratorPlanner === true ? [roleLabels.planner] : []),
        ...(binding.orchestratorExecutor === true ? [roleLabels.executor] : []),
      ],
    };
  });
}

export function buildRedactionRuleDisplayRows(value: unknown, invalidLabel: string): StructuredDisplayResult | null {
  return buildDisplayRows(value, DEFAULT_CONFIG_PREVIEW_LIMIT, (action, index) => ({
    tag: String(index + 1), primary: isRecord(action) && typeof action.ruleId === 'string' && isRedactionRuleId(action.ruleId) ? action.ruleId : invalidLabel,
  }));
}

export function displayModelBindings(value: unknown, displayTarget: (target: { type: 'route' | 'service'; id: string }) => string, modeLabel: (mode: 'add' | 'replace') => string): string {
  if (!Array.isArray(value)) return displayConfigValue(value);
  return value.map(binding => {
    if (!binding || typeof binding !== 'object') return displayConfigValue(binding);
    const source = binding.source ?? binding.alias ?? binding.model;
    const destination = `${binding.provider}/${binding.model}`;
    const target = binding.target;
    const protocolNames: Record<string, string> = { responses: 'Responses', chat_completions: 'Chat Completions', anthropic_messages: 'Anthropic Messages', gemini_generate_content: 'Gemini GenerateContent' };
    const protocol = target?.protocol ? ` · ${protocolNames[target.protocol] ?? target.protocol}` : '';
    const forwarding = target && ['route', 'service'].includes(target.type) ? ` · ${displayTarget(target)}` : '';
    const replace = source !== binding.model;
    return `${modeLabel(replace ? 'replace' : 'add')}: ${replace ? `${source} → ${destination}` : destination}${protocol}${forwarding}`;
  }).join('\n');
}
