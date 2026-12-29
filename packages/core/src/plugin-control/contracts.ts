/** Public contracts shared by a control-plane plugin and its host. */

import type { PluginConfigOptions } from '@jeffusion/bungee-types';
import type { PluginStorage } from '../plugin.types';
import type { PluginDurableState } from '../plugin-durable-state';
import type { PluginServices } from '../plugin-services';
import type { ManagementProvider, ManagementSubject, PluginPolicyPublication, DataPrincipal } from '../plugin-extensions';

export interface SecretValue {
  readonly version: number;
  readonly value: string;
}

export interface SecretStore {
  /** The host-injected namespace; plugins cannot select another namespace. */
  readonly namespace: string;
  get(key: string): Promise<SecretValue | null>;
  compareAndSet(key: string, expectedVersion: number | null, value: string): Promise<number>;
  delete(key: string, expectedVersion: number): Promise<void>;
}

export interface BoundControlClient {
  call<TResult = unknown>(method: string, payload: unknown, signal: AbortSignal): Promise<TResult>;
}

export interface CredentialLease {
  readonly version: number;
  readonly expiresAt: number;
  readonly headers: Readonly<Record<string, string>>;
}

/** A resource a provider plugin offers as a proxy endpoint. */
export interface EndpointProviderItem {
  readonly ref: string;
  readonly label: string;
  readonly subtitle?: string;
  readonly badge?: string;
  readonly profile: string;
  readonly available: boolean;
  readonly status?: 'active' | 'disabled' | 'reauth_required' | 'unavailable';
  readonly reason?: string;
}

export interface CredentialPolicy {
  readonly allowedOrigins: readonly string[];
  readonly allowedRequests: readonly CredentialRequestPolicy[];
  readonly allowedHeaderNames: readonly string[];
}

export interface CredentialOutboundHeaderProfile {
  readonly passthrough: readonly string[];
  readonly set: Readonly<Record<string, string>>;
}

export interface CredentialRequestPolicy {
  readonly pathname: string;
  readonly methods: readonly string[];
  readonly outboundHeaders?: CredentialOutboundHeaderProfile;
}

/** Bounded, redacted diagnostic fields; never attach an upstream body or stack. */
export interface RawResponseError {
  readonly source: 'upstream' | 'transport';
  readonly message: string;
  readonly code?: string;
  readonly type?: string;
}

export type RawResponseCompletion =
  | { readonly status: 'completed' }
  | { readonly status: 'failed'; readonly code: string; readonly error?: RawResponseError }
  | { readonly status: 'incomplete'; readonly code: string }
  | { readonly status: 'cancelled'; readonly code?: string };

export interface RawResponseResult {
  readonly response: Response;
  readonly completion: Promise<RawResponseCompletion>;
}

export interface BoundAttemptContext {
  readonly attemptId: string;
  readonly clientStreaming: boolean;
  readonly signal: AbortSignal;
  readonly boundClient: BoundControlClient;
}

export interface ControlHostContext {
  readonly signal: AbortSignal;
  /** Present during online preparation. Effects registered here run only after durable activation. */
  readonly afterActivation?: (effect: () => void | Promise<void>) => void;
  readonly managementOrigin?: string;
  readonly trustedSource?: (request: Request) => string;
  readonly secretStore: SecretStore;
  readonly storage: PluginStorage;
  /**
   * Same-process local service facade captured once per control instance. It is
   * optional only for legacy typed fixtures; the host always supplies it.
   */
  readonly services?: PluginServices;
  readonly durableState?: PluginDurableState;
  /** Host-only projected worker request and durable settlement barrier. */
  readonly resolveRpcCallee?: (callee: unknown) => unknown;
  readonly runAdmissionOperation?: (method: string, payload: unknown, callee: unknown, task: (target: import('../plugin-extensions').AdmissionTarget) => unknown | Promise<unknown>) => Promise<unknown>;
  readonly validateRouteReferences?: (routeIds: readonly string[]) => boolean | Promise<boolean>;
  readonly validateRoutingReferences?: (refs: {
    readonly routeIds?: readonly string[];
    readonly serviceIds?: readonly string[];
    readonly endpointIds?: readonly string[];
    readonly keyIds?: readonly string[];
  }) => boolean | Promise<boolean>;
  readonly readResourceExtensions?: (keyId: string) => Promise<unknown>;
  readonly validateKeyPolicyReferences?: (keyId: string, policy: unknown) => boolean | Promise<boolean>;
  readonly publishPolicy?: (policy: PluginPolicyPublication) => Promise<void>;
}

export interface ControlApiHandlerContext extends ControlHostContext {
  readonly request: Request;
  readonly requestSignal: AbortSignal;
  readonly subject?: ManagementSubject;
}

export interface ControlBindingIdentity {
  readonly plugin: string;
  readonly provider: string;
  readonly profile: string;
  readonly ref: string;
}

export interface ControlRpcContext extends ControlHostContext {
  readonly attempt: BoundAttemptContext;
  readonly binding: ControlBindingIdentity;
}

export interface ControlApiDeclaration {
  readonly path: string;
  readonly methods: readonly string[];
  readonly handler: string;
  readonly invoke: (context: ControlApiHandlerContext) => Response | Promise<Response>;
}

export interface ControlRpcDeclaration {
  readonly name: string;
  readonly handler: string;
  readonly invoke: (payload: unknown, context: ControlRpcContext) => unknown | Promise<unknown>;
}

export interface PluginControl {
  readonly api: readonly ControlApiDeclaration[];
  readonly rpc: readonly ControlRpcDeclaration[];
  readonly management?: ManagementProvider;
  readonly policy?: () => PluginPolicyPublication;
  readInternalDispatchAuthorization?(entryRouteId: string, targetRouteId: string):
    | { readonly authorized: boolean; readonly published: boolean }
    | Promise<{ readonly authorized: boolean; readonly published: boolean }>;
  grantInternalDispatch?(entryRouteId: string, targetRouteIds: readonly string[]):
    Promise<{ readonly published: boolean; readonly version: number }>;
  /** Set false only when ingress decisions are independent of settlement and cancellation. */
  readonly settlementAffectsPolicy?: boolean;
  start(): void | Promise<void>;
  dispose(): void | Promise<void>;
}

export type ControlApiTable = readonly ControlApiDeclaration[];
export type ControlRpcTable = readonly ControlRpcDeclaration[];

export interface OfflineRecoveryContext { readonly durableState: PluginDurableState; readonly now?: () => number }
export interface OfflineRecoveryPrompt {
  readonly name: string;
  readonly label: string;
  readonly secret: boolean;
}

export interface PluginRecoveryAction {
  readonly prompts: readonly OfflineRecoveryPrompt[];
  run(input: Record<string, string>, context: OfflineRecoveryContext): unknown | Promise<unknown>;
}

/** Identity recovery is terminal-only; structured stdin/files support plugin-state only. */
export type OfflineRecoveryCapability =
  | {readonly kind: 'identity'; readonly actions: Readonly<Record<string, PluginRecoveryAction>>}
  | {readonly kind: 'plugin-state'; recover(input: unknown, context: OfflineRecoveryContext): unknown | Promise<unknown>};

export interface ControlPlugin {
  /** Module loading, creation, and start prepare runtime services without external effects. */
  readonly supportsOnlinePreparation?: true;
  readManagementSetup?(state: Pick<PluginDurableState, 'get' | 'list'>): Promise<{initialized:boolean}>;
  readonly offlineRecovery?: OfflineRecoveryCapability;
  createControl(context: ControlHostContext): PluginControl;
  /** Read persisted protections even while runtime/control is unavailable. */
  readAdmissionRequirements?(state: Pick<PluginDurableState, 'get' | 'list'>): Promise<readonly string[]>;
  verifyDataPrincipal?(principal: DataPrincipal, state: Pick<PluginDurableState, 'get' | 'list'>): Promise<boolean>;
  readResourceCollection?(resource: string, state: Pick<PluginDurableState, 'get' | 'list'>): readonly unknown[] | Promise<readonly unknown[]>;
  /** Read a resource DTO without starting a disabled plugin or obtaining write capabilities. */
  readResource?(resource: string, id: string, state: Pick<PluginDurableState, 'get' | 'list'>):
    { value: unknown; usage?: unknown } | Promise<{ value: unknown; usage?: unknown }>;
}
