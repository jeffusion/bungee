/**
 * Public contract of the models-dev catalog provider.
 *
 * This is the ONLY file other plugins may import from models-dev. It contains the
 * declared service identity, the wire-contract snapshot literal and the data types
 * of the read surface; it never exposes the downloader, the private storage keys or
 * the internal catalog representation.
 *
 * Consumers must declare a real dependency on `models-dev` and consume the local
 * service for their own process. The service methods are synchronous and read an
 * already-loaded in-memory view: no per-request network or SQL is performed.
 */

/** Provider plugin name. Must match the manifest. */
export const MODELS_DEV_PLUGIN_NAME = 'models-dev';

/** Explicit catalog identity, independent from the provider's wire model name. */
export interface CatalogModelReference {
  readonly provider: string;
  readonly model: string;
}
export interface ModelIdentityDeclaration {
  readonly wireModel: string;
  readonly catalogModel: CatalogModelReference;
}
export const MODEL_IDENTITY_ANNOTATION_KEY = 'models-dev.model-identity';

/** The single upstream source; models-dev is the only component allowed to fetch it. */
export const MODELS_DEV_SOURCE_URL = 'https://models.dev/api.json';

/** Same-process local read service, published in both the control and worker processes. */
export const MODELS_DEV_CATALOG_SERVICE_ID = 'models-dev.catalog.v1';
export const MODELS_DEV_CATALOG_CONTRACT_VERSION = 1;

/** Versioned immutable snapshot of the full catalog, published by the control writer. */
export const MODELS_DEV_CATALOG_SNAPSHOT_ID = 'models-dev.catalog.snapshot.v1';
export const MODELS_DEV_CATALOG_SNAPSHOT_CONTRACT_VERSION = 1;
/**
 * One atomic record keeps fetchedAt and the immutable catalog with its version.
 * The catalog remains unrestricted JSON so every upstream field is preserved.
 */
export const MODELS_DEV_CATALOG_SNAPSHOT_SCHEMA = Object.freeze({
  type: 'object', properties: {
    version: { type: 'number', integer: true, minimum: 1 },
    fetchedAt: { type: 'number', minimum: 0 },
    catalog: { type: 'json', maxBytes: 32 * 1024 * 1024 },
  },
} as const);
export const MODELS_DEV_CATALOG_SNAPSHOT_CONTRACT = Object.freeze({
  id: MODELS_DEV_CATALOG_SNAPSHOT_ID,
  version: MODELS_DEV_CATALOG_SNAPSHOT_CONTRACT_VERSION,
  content: MODELS_DEV_CATALOG_SNAPSHOT_SCHEMA,
});

/** Catalog availability is separate from whether the service is published. */
export type ModelsDevCatalogState = 'empty' | 'ready' | 'stale' | 'failed';

export interface ModelsDevCatalogStatus {
  readonly state: ModelsDevCatalogState;
  /** Monotonic published data version; `null` before the first successful load. */
  readonly version: number | null;
  readonly fetchedAt: number | null;
  readonly providerCount: number;
  readonly modelCount: number;
  /** Last failure reason; `null` after a fully successful load. */
  readonly error: string | null;
}

export interface ModelsDevProviderSummary {
  readonly provider: string;
  readonly name: string;
  /** Normalized upstream API base (`provider.api`), or `null` when models.dev declares none. */
  readonly api: string | null;
  readonly modelCount: number;
}

/** One selectable catalog model. `provider` is the pricing provider, never the protocol. */
export interface ModelsDevModelOption {
  readonly provider: string;
  readonly providerName: string;
  readonly model: string;
  readonly name: string;
}

export interface ModelsDevModelPage {
  readonly models: readonly ModelsDevModelOption[];
  readonly total: number;
  /** 1-based page actually returned. */
  readonly page: number;
  readonly pageSize: number;
}

/** USD per million tokens, applied to the whole request at this input threshold. */
export interface ModelsDevContextTier {
  readonly minimumInputTokens: number;
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number | null;
  readonly cacheWrite: number | null;
}

/** A resolved catalog entry with optional ascending context price bands. */
export interface ModelsDevModelMatch {
  readonly provider: string;
  readonly model: string;
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number | null;
  readonly cacheWrite: number | null;
  readonly tiered: boolean;
  readonly contextTiers?: readonly ModelsDevContextTier[];
}

export interface ModelsDevProviderMatch {
  readonly provider: string;
}

/**
 * The declared local read surface. Implementations must be side-effect free and
 * must never throw for a miss/corruption of the current view: an unavailable
 * catalog returns an `empty`/`failed` status instead of a fabricated price.
 */
export interface ModelsDevCatalogService {
  status(): ModelsDevCatalogStatus;
  providers(): readonly ModelsDevProviderSummary[];
  modelOptions(input?: { readonly provider?: string; readonly search?: string; readonly page?: number; readonly pageSize?: number; readonly pricedOnly?: boolean }): ModelsDevModelPage;
  /**
   * Resolve exactly one catalog entry for a client model name.
   *
   * `url` (when supplied) is canonicalized to host + path and matched against the
   * full catalog's `provider.api`; more than one candidate is ambiguous and returns
   * null. `pricingProvider` is a catalog provider id and takes priority over URL and
   * prefix inference. A model id present under several providers without an explicit
   * provider is ambiguous. Matching defaults to exact and case-sensitive.
   * `estimate` additionally permits normalized names, original-lab prices and
   * dated members of the same family. Explicit provider IDs remain binding;
   * an unresolved URL is only a hint in estimate mode.
   */
  resolveModel(input: { readonly model: string; readonly pricingProvider?: string; readonly url?: string; readonly mode?: 'exact' | 'estimate' }): ModelsDevModelMatch | null;
  /** Resolve one provider from a real upstream URL via `provider.api`; ambiguous/none => null. */
  resolveProvider(input: { readonly url: string }): ModelsDevProviderMatch | null;
}

/** Capability reads are additive; existing catalog.v1 consumers stay unchanged. */
export const MODELS_DEV_CAPABILITIES_SERVICE_ID = 'models-dev.capabilities.v1';
export const MODELS_DEV_CAPABILITIES_CONTRACT_VERSION = 1;
/** Upstream control values; null/default do not name a concrete effort level. */
export type ModelsDevReasoningEffortValue = null | 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'default';
/** Validated models.dev reasoning_options, without inferred controls or levels. */
export type ModelsDevReasoningOption =
  | { readonly type: 'effort'; readonly values: readonly ModelsDevReasoningEffortValue[] }
  | { readonly type: 'toggle' }
  | { readonly type: 'budget_tokens'; readonly min?: number; readonly max?: number };
export type ModelsDevReasoningOptionsStatus = 'known' | 'missing' | 'invalid';
export interface ModelsDevCapabilities {
  readonly provider: string;
  readonly model: string;
  readonly name: string;
  readonly contextWindow: number | null;
  readonly outputLimit: number | null;
  readonly toolCall: boolean;
  readonly reasoning: boolean;
  /** null for missing/invalid metadata; a validated empty list remains known. */
  readonly reasoningOptions: readonly ModelsDevReasoningOption[] | null;
  readonly reasoningOptionsStatus: ModelsDevReasoningOptionsStatus;
  /** Version of the same complete snapshot that supplied all fields of this result. */
  readonly catalogVersion: number;
  readonly inputModalities: readonly string[];
}
export interface ModelsDevCapabilitiesService {
  status(): ModelsDevCatalogStatus;
  /** Without a provider, require a unique exact model or a declared API URL match. */
  model(input: { readonly provider?: string; readonly model: string; readonly url?: string }): ModelsDevCapabilities | null;
}
