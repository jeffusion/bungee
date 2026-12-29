import type { PluginDurableState, DurableJson } from './plugin-durable-state';

/** Anonymous is an explicit, signed data identity; it carries no key authority. */
export type DataPrincipal = { readonly domain: string; readonly keyId: string; readonly credentialVersion: number };
export const ANONYMOUS_PRINCIPAL: DataPrincipal = Object.freeze({domain: 'anonymous', keyId: '', credentialVersion: 0});
export interface CredentialCarrier { readonly kind: 'header' | 'query'; readonly name: string }
export interface AuthenticatedCredentialMatch {
  readonly principal: DataPrincipal;
  readonly extractorId: string;
  readonly carrier: CredentialCarrier;
}
export interface RejectedCredentialObservation {
  readonly extractorId: string;
  readonly carrier: CredentialCarrier;
  readonly reason: 'invalid' | 'expired' | 'revoked' | 'ambiguous';
}
export interface DataAuthenticationEvidence {
  readonly matches: readonly AuthenticatedCredentialMatch[];
  readonly rejections?: readonly RejectedCredentialObservation[];
  readonly overflow?: true;
  readonly policyDigest?: string;
}
export interface DataAuthenticationResult {
  readonly principal: DataPrincipal;
  readonly authentication?: DataAuthenticationEvidence;
}
export interface AdmissionRequirement { readonly plugin: string; readonly routeIds: readonly string[] }
/** Public contracts. Business rules belong to the implementing plugin. */
export interface ManagementSubject {
  readonly id: string;
  readonly provider: string;
  readonly capabilities: readonly string[];
  readonly requiresPasswordChange?: boolean;
}
export interface ManagementProvider {
  setupStatus(): Promise<'uninitialized' | 'ready'>;
  initialize(request: Request): Promise<Response>;
  authenticate(request: Request): Promise<ManagementSubject | null>;
  /** Revalidate the issued session and capability on every call, including during long-lived streams. */
  authorize(subject: ManagementSubject, capability: string): Promise<boolean>;
  login(request: Request): Promise<Response>;
  /** Public login interactions are dispatched only to the selected provider. */
  loginOptions?(request: Request): Promise<Response>;
  beginLogin?(request: Request): Promise<Response>;
  completeLogin?(request: Request): Promise<Response>;
  logout(request: Request): Promise<Response>;
  bootstrap(input: unknown): Promise<void>;
  hasIdentity(): Promise<boolean>;
  revokeSessions(): Promise<void>;
  validateWrite?(request: Request): void;
  csrfToken?(request: Request): string | undefined;
  /** Optional browser cookie renewal after successful session verification. Must not extend the server-side absolute deadline. */
  sessionCookie?(request: Request): Promise<string | undefined>;
}
export interface AdmissionTarget {
  /** Host-pinned entry scope for one internal handoff. */
  readonly entryRouteId?: string;
  /** Host-selected dispatch, not a claim supplied by the external client. */
  readonly internalDispatch?: {
    readonly plugin: string;
    readonly targetType: 'route' | 'service';
    readonly auxiliary?: true;
  };
  readonly requestId: string;
  readonly attemptId: string;
  readonly principal: DataPrincipal;
  readonly authentication?: DataAuthenticationEvidence;
  readonly routeId: string;
  readonly serviceId: string | null;
  readonly serviceIds?: readonly string[];
  readonly upstreamId: string;
  readonly url: string;
  readonly model: string | null;
  readonly clientModel?: string | null;
  readonly now: number;
}
export interface AdmissionDenial {
  readonly error: string;
  readonly status: 401 | 403 | 429 | 503 | 422;
  readonly retryAfter?: number;
}
export interface AdmissionPlan {
  /** A complete JSON state replacement, staged by Host before the common decision. */
  readonly state?: DurableJson;
  /** Immutable policy snapshot retained by the grant for subsequent attempts. */
  readonly snapshot?: DurableJson;
  readonly denial?: AdmissionDenial;
}
export interface IngressPlugin {
  /** Effective policy demand; no policy means no content decoding. */
  bodyRequirements(target: AdmissionTarget, policy: DurableJson): { readonly request: 'none' | 'json-read' | 'json-if-present' };
  /** Optional per-principal state. Policies are frozen; plans receive only this key's clones.
   * Expiry must mean absence is behaviorally equivalent to retaining the state. */
  keyedState?: {
    readonly capacity: number;
    policyForKey(policy: DurableJson, keyId: string): DurableJson;
    expiresAt(state: DurableJson): number;
    reconcile(state: DurableJson, policy: DurableJson, now: number,
      transition?: { readonly previousActivation: number; readonly deferUntilActivation: boolean }): DurableJson;
  };
  authenticate?(request: Request, policy: DurableJson, now: number): DataAuthenticationResult | null;
  resolveStripCarriers?(target: AdmissionTarget, policy: DurableJson): readonly CredentialCarrier[];
  resolveIdentity?(target: AdmissionTarget, policy: DurableJson): DataPrincipal;
  /** Explicit authorization by this protector for a target-only anonymous handoff. */
  allowsInternalAnonymous?(target: AdmissionTarget, policy: DurableJson): boolean;
  /** Pure access decision before preparation/cache reuse; never plans or debits state. */
  authorize?(target: AdmissionTarget, policy: DurableJson): AdmissionDenial | null;
  plan(target: AdmissionTarget, policy: DurableJson, state: DurableJson, policyActivatedAt?: number): AdmissionPlan;
  beforeAttempt?(target: AdmissionTarget, snapshot: DurableJson, policy?: DurableJson): AdmissionDenial | { readonly denial?: AdmissionDenial; readonly snapshot?: DurableJson } | null;
}
export interface IngressPluginModule { createIngress(): IngressPlugin }
export interface PluginStateRpcContext {
  readonly state: PluginDurableState;
  readonly requestId: string;
  readonly attemptId: string;
  readonly principal: DataPrincipal;
}
export interface PluginPolicyPublication {
  readonly version: number;
  readonly value: DurableJson;
}
