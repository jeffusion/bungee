import { randomUUID } from 'node:crypto';
import type { ConfigurationAggregate, PluginBinding, PluginConfigOptions, RedactionRule } from '@jeffusion/bungee-types';
import { MAX_REDACTION_RULES, resolveRedactionActions, validateRedactionCatalog } from '@jeffusion/bungee-types/redaction';
import { mapPluginBindings, pluginBindings } from './plugin-bindings';
import { ConfigRepositoryError } from './repository-types';
import { isObject } from './validation';

export const INLINE_REDACTION_PLUGIN = 'request-body-redaction';
const UPGRADE = 'redaction rule catalog upgrade';

function unusable(binding: PluginBinding): ConfigRepositoryError {
  return new ConfigRepositoryError('migration_failed',
    `${UPGRADE} cannot convert binding ${binding.id}; remove or fix its inline rules with the previous executable before upgrading`);
}

/** Inline rule arrays were the persisted binding format before the shared rule catalog. */
export function inlineRedactionRules(binding: PluginBinding): unknown {
  return binding.name === INLINE_REDACTION_PLUGIN ? binding.options?.rules : undefined;
}

/** True when a redaction binding still carries the inline rule arrays that predate the rule catalog. */
export function isHistoricalRedactionBinding(binding: PluginBinding): boolean {
  return inlineRedactionRules(binding) !== undefined;
}

function catalogEntry(value: unknown, binding: PluginBinding, index: number): { rule: RedactionRule; replacement?: string } {
  if (!isObject(value) || Object.keys(value).some(key => !['type', 'pattern', 'replacement'].includes(key))) {
    throw unusable(binding);
  }
  const { type, pattern } = value;
  const replacement = value.replacement;
  if ((type !== 'literal' && type !== 'regex') || typeof pattern !== 'string') throw unusable(binding);
  if (replacement !== undefined && typeof replacement !== 'string') throw unusable(binding);
  return { rule: { id: randomUUID(), name: `Rule ${index + 1}`, type, pattern },
    ...(typeof replacement === 'string' ? { replacement } : {}) };
}

/**
 * Lifts inline rules into the shared catalog and moves each replacement onto the binding action:
 * one catalog entry per occurrence, so each binding keeps its own order, repeats and replacements.
 * A disabled binding with empty rules becomes the pending setup shape. Returns null when nothing needs converting.
 */
export function liftInlineRedactionRules(aggregate: ConfigurationAggregate): ConfigurationAggregate | null {
  const rules: RedactionRule[] = [];
  let converted = false;
  const logical = mapPluginBindings(aggregate.logical_configuration, binding => {
    if (binding.name !== INLINE_REDACTION_PLUGIN) return binding;
    const previous = binding.options;
    const inline = inlineRedactionRules(binding);
    const hasUnreleasedOption = previous !== undefined
      && (Object.hasOwn(previous, 'ruleIds') || Object.hasOwn(previous, 'actions'));
    if (inline === undefined) {
      // A disabled binding without rules is attached but still pending setup.
      if (!binding.enabled && !hasUnreleasedOption) return binding;
      throw unusable(binding);
    }
    if (hasUnreleasedOption || !Array.isArray(inline)) throw unusable(binding);
    const { rules: _inline, ...options } = previous!;
    const { options: _previous, ...rest } = binding;
    converted = true;
    if (inline.length === 0) {
      // A cleared binding keeps the plugin attached, disabled and without rules; the rest of its options stay.
      if (binding.enabled) throw unusable(binding);
      return { ...rest, ...(Object.keys(options).length ? { options } : {}) };
    }
    if (inline.length > MAX_REDACTION_RULES) throw unusable(binding);
    const actions: PluginConfigOptions[] = inline.map(rule => {
      const entry = catalogEntry(rule, binding, rules.length);
      rules.push(entry.rule);
      const action: PluginConfigOptions = { ruleId: entry.rule.id };
      if (entry.replacement !== undefined) action.replacement = entry.replacement;
      return action;
    });
    return { ...rest, options: { ...options, actions } };
  });
  if (!converted) return null;
  if (rules.length === 0) return { ...aggregate, logical_configuration: logical };
  const logging = aggregate.logical_configuration.logging;
  const redaction = { rules, logRuleIds: [] };
  if (!validateRedactionCatalog(redaction)) {
    throw new ConfigRepositoryError('migration_failed',
      `${UPGRADE} produced an invalid rule catalog; fix invalid inline rules with the previous executable before upgrading`);
  }
  for (const [binding] of pluginBindings(logical)) {
    if (binding.name !== INLINE_REDACTION_PLUGIN || binding.options?.actions === undefined) continue;
    if (resolveRedactionActions(redaction, binding.options.actions) === null) throw unusable(binding);
  }
  return { ...aggregate, logical_configuration: { ...logical, logging: { ...logging, redaction } } };
}
