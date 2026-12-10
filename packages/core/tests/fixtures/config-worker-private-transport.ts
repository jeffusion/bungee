import type { Sha256Digest } from '@jeffusion/bungee-types';
import {
  INTERNAL_SERVING_TARGET_HEADER,
  INTERNAL_SERVING_TARGET_MAC_HEADER,
  INTERNAL_TRANSPORT_ORIGINAL_URL_HEADER,
  INTERNAL_TRANSPORT_TOKEN_HEADER,
  parseWorkerTransportSecret,
  serializeTrustedServingTarget,
  signServingTarget,
  type TrustedServingTarget,
} from '../../src/config-worker/private-transport';

export const TEST_WORKER_TRANSPORT_SECRET = parseWorkerTransportSecret('A'.repeat(43));
export const TEST_WORKER_BOOT_NONCE = '92000000-0000-4000-8000-000000000001';

type ServingCommand = {
  readonly master_generation: string;
  readonly worker_instance_id: string;
  readonly worker_slot: number;
  readonly revision: number;
  readonly content_hash: Sha256Digest;
  readonly plugin_catalog_hash: Sha256Digest;
};

/** Exact target the ingress would sign for this worker and start command. */
export function workerServingTarget(
  command: ServingCommand,
  overrides?: Partial<TrustedServingTarget>,
): TrustedServingTarget {
  return {
    master_generation: command.master_generation,
    worker_instance_id: command.worker_instance_id,
    boot_nonce: TEST_WORKER_BOOT_NONCE,
    worker_slot: command.worker_slot,
    revision: command.revision,
    content_hash: command.content_hash,
    plugin_catalog_hash: command.plugin_catalog_hash,
    ...overrides,
  };
}

export function privateWorkerHeaders(
  originalUrl: string,
  initial?: HeadersInit,
  options: {
    readonly method?: string;
    readonly servingTarget?: TrustedServingTarget | null;
    readonly secret?: string;
  } = {},
): Headers {
  const secret = options.secret ?? TEST_WORKER_TRANSPORT_SECRET;
  const method = options.method ?? 'GET';
  const headers = new Headers(initial);
  headers.set(INTERNAL_TRANSPORT_TOKEN_HEADER, secret);
  headers.set(INTERNAL_TRANSPORT_ORIGINAL_URL_HEADER, originalUrl);
  if (options.servingTarget !== undefined && options.servingTarget !== null) {
    const wire = serializeTrustedServingTarget(options.servingTarget);
    headers.set(INTERNAL_SERVING_TARGET_HEADER, wire);
    headers.set(INTERNAL_SERVING_TARGET_MAC_HEADER, signServingTarget(wire, method, originalUrl, secret));
  }
  return headers;
}
