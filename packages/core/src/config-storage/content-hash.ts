import type { ConfigurationAggregate, Sha256Digest } from '@jeffusion/bungee-types';
import canonicalize from 'canonicalize';
import { snapshotJsonGraph } from './json-preflight';

export class ConfigurationHashError extends Error {
  readonly name = 'ConfigurationHashError';

  constructor(readonly cause: unknown) {
    super('RFC 8785 canonicalization failed', { cause });
  }
}

export function canonicalJson(value: unknown): string {
  try {
    const result = canonicalize(snapshotJsonGraph(value));
    if (result === undefined) throw new TypeError('canonicalize returned undefined');
    return result;
  } catch (error) {
    throw new ConfigurationHashError(error);
  }
}

/** Compare JSON-shaped data without making object key order significant. */
export function canonicalJsonEquals(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object') return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    for (let index = 0; index < left.length; index++) {
      if (!canonicalJsonEquals(left[index] ?? null, right[index] ?? null)) return false;
    }
    return true;
  }
  const a = left as Record<string, unknown>;
  const b = right as Record<string, unknown>;
  const keys = Object.keys(a).filter(key => a[key] !== undefined);
  return keys.length === Object.keys(b).filter(key => b[key] !== undefined).length
    && keys.every(key => Object.hasOwn(b, key) && b[key] !== undefined && canonicalJsonEquals(a[key], b[key]));
}

export function hashConfigurationContent(value: unknown): Sha256Digest {
  const bytes = new TextEncoder().encode(canonicalJson(value));
  const hex = new Bun.CryptoHasher('sha256').update(bytes).digest('hex');
  return `sha256:${hex}`;
}

export type ConfigurationRequestIdentity = {
  readonly management_provider?: string | null;
  readonly offline_management?: boolean;
  readonly kind: 'config' | 'admin_state';
  readonly expected_revision: number;
  readonly aggregate: ConfigurationAggregate;
  readonly target_worker_slots: readonly number[];
};

export function hashConfigurationRequest(identity: ConfigurationRequestIdentity): Sha256Digest {
  return hashConfigurationContent({
    ...(identity.management_provider == null ? {} : { management_provider: identity.management_provider }),
    ...(identity.offline_management ? { offline_management: true } : {}),
    kind: identity.kind,
    expected_revision: identity.expected_revision,
    aggregate: identity.aggregate,
    target_worker_slots: [...identity.target_worker_slots].sort((left, right) => left - right),
  });
}
