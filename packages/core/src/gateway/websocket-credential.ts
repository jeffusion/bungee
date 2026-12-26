import type { RuntimeUpstream } from '../worker/types';
import { getPluginRegistry } from '../worker/state/plugin-manager';
import { getBoundControlClient } from '../config-worker/runtime-dependencies';
import { credentialPolicyFromProvider, assertCredentialTarget, stripCredentialHeaders, applyOutboundHeaderProfile, validateCredentialLease } from '../worker/request/credential';

/** Uses the same exact endpoint/provider/origin credential policy as HTTP attempts. */
export async function websocketCredential(upstream: RuntimeUpstream, url: URL, sourceHeaders: Headers,
  revision: number, attemptId: string, signal: AbortSignal, extraHeaderNames: readonly string[] = []): Promise<Headers> {
  const endpoint = upstream as RuntimeUpstream & { provider?: { plugin?: unknown; provider?: unknown; profile?: unknown; ref?: unknown } };
  const marker = endpoint.provider;
  if (!marker) return sourceHeaders;
  if (![marker.plugin, marker.provider, marker.profile, marker.ref].every(value => typeof value === 'string' && value.length > 0)) {
    throw new Error('invalid endpoint provider binding');
  }
  const provider = marker as { plugin: string; provider: string; profile: string; ref: string };
  const snapshot = getPluginRegistry()?.getPluginStateSnapshot(provider.plugin);
  const control = snapshot?.manifest?.control;
  if (!snapshot?.manifest || snapshot.persistedEnabled === 'disabled' || !control || !upstream.id) throw new Error('managed binding unavailable');
  const policy = credentialPolicyFromProvider(snapshot.manifest, provider.provider, provider.profile);
  const source = new URL(upstream.target);
  const expected = url.href;
  const profile = assertCredentialTarget(url, source, policy, 'GET', url.pathname);
  stripCredentialHeaders(sourceHeaders, policy, extraHeaderNames);
  // WS subprotocol negotiation belongs to the transport, independent of fixed credential headers.
  const headers = profile.outboundHeaders ? applyOutboundHeaderProfile(sourceHeaders, profile.outboundHeaders) : sourceHeaders;
  const credentialMethod = control.rpc.find(entry => entry.name === 'getCredential');
  if (!credentialMethod) throw new Error('credential method unavailable');
  const client = getBoundControlClient({ plugin: provider.plugin, provider: provider.provider, profile: provider.profile, ref: provider.ref },
    { revision, endpointId: upstream.id, attemptId });
  const lease = validateCredentialLease(await client.call(credentialMethod.name,{},signal));
  if (signal.aborted || url.href!==expected) throw new Error('credential target changed');
  assertCredentialTarget(url,source,policy,'GET',url.pathname);
  const allowed = new Set(policy.allowedHeaderNames.map(name=>name.toLowerCase()));
  let count = 0;
  for (const [name,value] of Object.entries(lease.headers)) if (allowed.has(name.toLowerCase())) {headers.set(name,value);count++;}
  if (!count) throw new Error('empty credential lease');
  return headers;
}
