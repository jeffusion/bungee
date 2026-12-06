export const AGY_MODEL_PREFIX = 'agy-ext-';

// Cloud Code uses numbers in the catalog and mixed enum values on generation requests.
export const AGY_THINKING_LEVELS = {
  low: { catalog: 1, wire: 'LOW', label: 'Low' },
  medium: { catalog: 2, wire: 'MEDIUM', label: 'Medium' },
  high: { catalog: 3, wire: 'HIGH', label: 'High' },
  xhigh: { catalog: 100, wire: 100, label: 'Extra High' },
  max: { catalog: 101, wire: 101, label: 'Max' },
} as const;

export type AgyEffort = keyof typeof AGY_THINKING_LEVELS;

export function isAgyEffort(value: string): value is AgyEffort {
  return Object.hasOwn(AGY_THINKING_LEVELS, value);
}

export function agyBindingId(binding: { alias?: string; source?: string }): string {
  return binding.source ?? (binding.alias ? AGY_MODEL_PREFIX + binding.alias : '');
}
