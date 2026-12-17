import type { LogicalConfiguration, PluginBinding, RedactionAction, RedactionCatalog, RedactionRule } from '@jeffusion/bungee-types';
import { resolveRedactionActions, validateRedactionCatalog } from '@jeffusion/bungee-types/redaction';
import { isEqual } from 'lodash-es';
import type { EditorPluginBinding } from './config-adapters';
import type { PluginBindingCatalog } from './plugins';

export interface RedactionCommitContext {
  readonly pluginNames: readonly string[];
  /** Newly created rules in this editor draft (not yet persisted). */
  readonly pendingRules: readonly RedactionRule[];
  /** Snapshot of existing catalog rules referenced by this draft when loaded/selected. */
  readonly baselineRules: readonly RedactionRule[];
}

export class RedactionRuleConflictError extends Error {
  constructor() {
    super('redaction_rule_conflict');
    this.name = 'RedactionRuleConflictError';
  }
}

export const outboundSample = 'CUST-1042 · ORD-328';
export function redactionPlugins(catalog?: PluginBindingCatalog | null) {
  if (!catalog) return [];
  return catalog.plugins.filter(item => item.bodyRedaction || catalog.schemas[item.name]?.bodyRedaction).map(item => item.name);
}

export function bindingActions(binding: Pick<PluginBinding, 'options'>): RedactionAction[] {
  const actions = binding.options?.actions;
  return Array.isArray(actions) ? actions as unknown as RedactionAction[] : [];
}

export function withBindingActions(binding: EditorPluginBinding, next: RedactionAction[], enabled: boolean): EditorPluginBinding {
  // Explicitly clear options: omitted options inherit the saved binding during conversion.
  const options = { ...binding.options };
  if (next.length) options.actions = next.map(action => ({ ...action }));
  else delete options.actions;
  return { ...binding, enabled: next.length > 0 && enabled, options };
}

export function outboundBindings(plugins: readonly (EditorPluginBinding | string)[] | undefined, names: readonly string[]) {
  return (plugins ?? []).flatMap(item => typeof item === 'string' || !names.includes(item.name) ? [] : [{
    name: item.name, enabled: item.enabled !== false, actions: bindingActions(item),
  }]);
}
export type OutboundBindings = ReturnType<typeof outboundBindings>;

export function validBindings(catalog: RedactionCatalog, bindings: OutboundBindings) {
  return bindings.every(binding => binding.actions.length
    ? !!resolveRedactionActions(catalog, binding.actions) : !binding.enabled);
}

/**
 * Merge pending new redaction rules into the latest logical configuration without
 * overwriting concurrent catalog edits or logRuleIds. Throws RedactionRuleConflictError
 * if a referenced shared definition changed or was deleted after review.
 */
export function mergeRedactionForCommit(
  logical: LogicalConfiguration,
  plugins: readonly PluginBinding[],
  context?: RedactionCommitContext,
): LogicalConfiguration {
  if (!context) return logical;
  const bindings = outboundBindings(plugins, context.pluginNames);
  const used = new Set(bindings.flatMap(binding => binding.actions.map(action => action.ruleId)));
  const current = logical.logging?.redaction ?? { rules: [], logRuleIds: [] };
  const currentById = new Map(current.rules.map(rule => [rule.id, rule]));
  const pendingById = new Map(context.pendingRules.map(rule => [rule.id, rule]));

  for (const base of context.baselineRules) {
    if (!used.has(base.id) || pendingById.has(base.id)) continue;
    const live = currentById.get(base.id);
    if (!live || live.type !== base.type || live.pattern !== base.pattern) {
      throw new RedactionRuleConflictError();
    }
  }

  const additions = context.pendingRules.filter(rule => used.has(rule.id) && !currentById.has(rule.id));
  for (const rule of context.pendingRules) {
    if (!used.has(rule.id)) continue;
    const live = currentById.get(rule.id);
    if (live && !isEqual(live, rule)) throw new RedactionRuleConflictError();
  }
  const nextCatalog = { rules: [...current.rules, ...additions], logRuleIds: [...current.logRuleIds] };
  if (!validBindings(nextCatalog, bindings)) throw new RedactionRuleConflictError();
  if (!additions.length) return logical;
  if (!validateRedactionCatalog(nextCatalog)) throw new Error('invalid_redaction_catalog');
  return { ...logical, logging: { ...logical.logging, redaction: nextCatalog } };
}
