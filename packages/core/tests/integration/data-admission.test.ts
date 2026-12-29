import { afterAll as afterDataPlaneTests } from 'bun:test';
import { createDataPlaneRuntime } from '../helpers/data-plane-runtime';
const dataPlaneRuntime = await createDataPlaneRuntime();
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { localAdmissionSelector, servingWorker } from '../fixtures/public-listener';
import { fileURLToPath } from 'node:url';

import {expect, test} from 'bun:test';
import {createHash, randomUUID} from 'node:crypto';
import type { AdmissionPluginPublication } from '../../src/data-admission/host';
const { DataAdmissionHost } = await import('../../src/data-admission/host');
const { verifyInternalAnonymousAdmission, verifyObservation, createDataAdmissionRpcServer, createSignedWorkerRpcServer, createSignedWorkerRpcClient, DATA_ADMISSION_RPC_PATH, parseAdmissionTarget } = await import('../../src/data-admission/rpc');
const { WorkerRequestAdmission, setWorkerAdmissionSession } = await import('../../src/data-admission/worker');
const { generateWorkerTransportSecret, restoreWorkerTransportRequest, getTrustedDataIdentity } = await import('../../src/config-worker/private-transport');
const { privateRequestHeaders } = await import('../../src/public-listener/headers');
const { createPublicRequestForwarder } = await import('../../src/public-listener/forwarding');
const { handleRequest } = await import('../../src/worker/request/handler');
import type { AdmissionTarget, DataPrincipal } from '../../src/plugin-extensions';
const { ANONYMOUS_PRINCIPAL } = await import('../../src/plugin-extensions');
const { ScopedPluginRegistry, setScopedPluginRegistry } = await import('../../src/scoped-plugin-registry');
import type {AppConfig} from '@jeffusion/bungee-types';
import type {RateLimitWorkerIdentity} from '../../src/rate-limit';
const { registerRequestLogs, requestLogWriter } = await import('../helpers/request-log');
import type { RequestLoggerDependencies } from '../../src/logger/request-logger';
import type { AccessPublication, CredentialExtractor } from '../../../../plugins/key-access/server/policy';
const { createIngress: accessIngress } = await import('../../../../plugins/key-access/server/policy');
const { createIngress: rateIngress } = await import('../../../../plugins/key-rate-limit/server/policy');
const { createIngress: budgetIngress } = await import('../../../../plugins/token-budget/server/policy');
const token = `bng_data_${'A'.repeat(43)}`;
const principal = {domain: 'data', keyId: 'key', credentialVersion: 1};
const worker: RateLimitWorkerIdentity = {role: 'worker', master_generation: randomUUID(), process_instance_id: randomUUID(), boot_nonce: randomUUID(), worker_slot: 0};
const catalogHash = 'a'.repeat(64);
const target = (h?: InstanceType<typeof DataAdmissionHost>): AdmissionTarget => ({requestId: randomUUID(), attemptId: randomUUID(), ...(h?.authenticate(new Request('http://public', {headers: {authorization: `Bearer ${token}`}})) ?? {principal}), routeId: 'route', serviceId: 'service', upstreamId: 'up', url: 'http://127.0.0.1/test', model: 'm', now: Date.now()});
function access(): AccessPublication {return {protectedRouteIds: ['route', 'other'], byKey: {key: {routes: ['route'], models: ['m']}}, credentials: [{id: 'key', domain: 'data', name: 'test', prefix: 'bng_data_A', digest: createHash('sha256').update(token).digest('hex'), createdAt: 1, expiresAt: null, revokedAt: null, credentialVersion: 1}]};}
const accessPlugin = (value = access()): AdmissionPluginPublication => ({name: 'key-access', entry: 'access', catalogHash, policy: value as any});
function host() {return new DataAdmissionHost({authorizeWorker: () => 'active', catalogHash: () => catalogHash, loadPlugin: async entry => ({createIngress: entry === 'access' ? accessIngress : entry === 'rate' ? rateIngress : budgetIngress})});}
test('default public and invalid Bearer are anonymous; protection is explicit per route, never per service', async () => {
  const h = host(); await h.publish({version: 1, plugins: []});
  expect(h.authenticate(new Request('http://public', {headers: {authorization: 'Bearer invalid'}})).principal).toEqual(ANONYMOUS_PRINCIPAL);
  expect(h.admit(target(), worker).principal).toEqual(ANONYMOUS_PRINCIPAL);
  await h.publish({version: 2, plugins: [accessPlugin()], routeRequirements: [{plugin: 'key-access', routeIds: ['route', 'other']}]});
  expect(() => h.admit({...target(), principal: ANONYMOUS_PRINCIPAL}, worker)).toThrow('unauthorized');
  expect(h.admit({...target(), routeId: 'public'}, worker).principal).toEqual(ANONYMOUS_PRINCIPAL);
  expect(() => h.admit({...target(h), routeId: 'other'}, worker)).toThrow('key-access.scope_denied');
  expect(h.admit({...target(h), serviceId: null}, worker).principal).toEqual(principal);
});
test('public requests carrying valid Keys never consume rate or token budget', async () => {
  const h = host(); await h.publish({version: 1, plugins: [accessPlugin(), {name: 'key-rate-limit', entry: 'rate', catalogHash, policy: {byKey: {key: {rps: 1, burst: 1}}}}, {name: 'token-budget', entry: 'budget', catalogHash, policy: {version: 1, rules: [{id: 'k-limit', name: 'K', enabled: true, match: {}, subject: {scope: 'per_key'}, unit: 'tokens', mode: 'cumulative', limit: 1}], buckets: [{ruleId: 'k-limit', bucketKey: 'key', cumulative: 1, monthly: {}, daily: {}, weekly: {}, hasUnknownTokens: false, hasUnknownMoney: false, cumulativeNanoUsd: 0, monthlyNanoUsd: {}, dailyNanoUsd: {}, weeklyNanoUsd: {}}]}}]});
  for (let i = 0; i < 3; i++) {
    const grant = h.admit({...target(h), routeId: 'public'}, worker);
    expect(grant.principal).toEqual(ANONYMOUS_PRINCIPAL); expect(grant.snapshots['key-rate-limit']).toBeNull(); expect(grant.snapshots['token-budget']).toBeNull();
  }
});
test('persistent protections fail closed when plugin is removed, invalid, or fails publication', async () => {
  const h = host(); await h.publish({version: 1, plugins: [accessPlugin()], routeRequirements: [{plugin: 'key-access', routeIds: ['route']}]});
  await h.publish({version: 2, plugins: []});
  expect(() => h.admit(target(), worker)).toThrow('route_protection_unavailable');
  expect(h.admit({...target(), routeId: 'public'}, worker).principal).toEqual(ANONYMOUS_PRINCIPAL);
  await h.publish({version: 3, plugins: [{...accessPlugin(), policy: null}]});
  expect(() => h.admit(target(), worker)).toThrow('route_protection_unavailable');
  await expect(h.publish({version: 4, plugins: [{...accessPlugin(), catalogHash: 'wrong'}]})).rejects.toThrow();
  expect(h.status().version).toBe(3); expect(() => h.admit(target(), worker)).toThrow('route_protection_unavailable');
});
test('revocation and expiry reject new admissions but existing grants survive, with pinned route and model scopes', async () => {
  const h = host(); await h.publish({version: 1, plugins: [accessPlugin()]}); const t = target(h), grant = h.admit(t, worker);
  expect(h.admit(t, worker)).toBe(grant);
  const revoked = access(); revoked.credentials[0]!.revokedAt = Date.now(); revoked.credentials[0]!.credentialVersion++;
  await h.publish({version: 2, plugins: [accessPlugin(revoked)]});
  expect(() => h.admit(target(h), worker)).toThrow('unauthorized');
  expect(h.beforeAttempt(t, worker)).toBe(grant);
  expect(() => h.beforeAttempt({...t, routeId: 'other'}, worker)).toThrow('admission_identity_mismatch');
  expect(() => h.beforeAttempt({...t, model: 'm-suffix'}, worker)).toThrow('key-access.scope_denied');
  expect(h.authenticate(new Request('http://localhost', {headers: {authorization: `Bearer ${token}`}})).principal).toEqual(ANONYMOUS_PRINCIPAL);
  const expired = access(); expired.credentials[0]!.expiresAt = Date.now() - 1;
  await h.publish({version: 3, plugins: [accessPlugin(expired)]}); expect(() => h.admit(target(h), worker)).toThrow('unauthorized');
});
test('staged plans are atomic and uncertain state freezes only affected authenticated scope', async () => {
  let reject = true; const states: unknown[] = [];
  const h = new DataAdmissionHost({authorizeWorker: () => 'active', catalogHash: () => catalogHash, loadPlugin: async entry => ({createIngress: () => entry === 'access' ? accessIngress() : entry === 'rate' ? {bodyRequirements() { return Object.freeze({ request: 'none' }); }, plan(_t, _p, state) {states.push(state); return {state: Number(state ?? 0)+1, snapshot: true};}} : {bodyRequirements() { return Object.freeze({ request: 'none' }); }, plan() {return reject ? {denial: {error: 'rejected', status: 403}} : {snapshot: null};}}})});
  const plugins = [accessPlugin(), {name: 'rate', entry: 'rate', catalogHash, policy: null}, {name: 'gate', entry: 'gate', catalogHash, policy: null}];
  await h.publish({version: 1, plugins}); const t = target(h); expect(() => h.admit(t, worker)).toThrow('rejected'); reject = false;
  h.admit(t, worker); expect(states).toEqual([null, null]);
  h.freezePluginKey('rate', principal.keyId); expect(() => h.admit(target(h), worker)).toThrow('plugin_state_unavailable');
  await h.publish({version: 2, plugins, unblock: [{plugin: 'rate', keyId: principal.keyId}]}); expect(h.admit(target(h), worker)).toBeDefined();
});
test('signed anonymous and Key transport preserve Authorization and reject forged identity', () => {
  const secret = generateWorkerTransportSecret();
  for (const identityPrincipal of [principal, ANONYMOUS_PRINCIPAL]) {
    const requestId = randomUUID(); const request = new Request('http://localhost/test', {headers: {authorization: `Bearer ${token}`, 'x-bungee-internal-data-identity': 'spoof'}});
    const headers = privateRequestHeaders(request, secret, undefined, {requestId, principal: identityPrincipal});
    const restored = restoreWorkerTransportRequest(new Request('http://127.0.0.1/private', {headers}), secret);
    expect(headers.get('authorization')).toBe(`Bearer ${token}`);
    expect(restored.ok).toBe(true); if (restored.ok) {expect(getTrustedDataIdentity(restored.request)?.principal).toEqual(identityPrincipal); expect(restored.request.headers.get('authorization')).toBe(`Bearer ${token}`);}
    headers.set('x-bungee-internal-data-identity', JSON.stringify({requestId: randomUUID(), principal: identityPrincipal}));
    expect(restoreWorkerTransportRequest(new Request('http://127.0.0.1/private', {headers}), secret).ok).toBe(false);
  }
  for (const invalid of [{...ANONYMOUS_PRINCIPAL, keyId: 'key'}, {...ANONYMOUS_PRINCIPAL, credentialVersion: 1}, {...ANONYMOUS_PRINCIPAL, extra: true}]) {
    const request = new Request('http://localhost/test');
    const headers = privateRequestHeaders(request, secret, undefined, {requestId: randomUUID(), principal: invalid});
    expect(restoreWorkerTransportRequest(new Request('http://127.0.0.1/private', {headers}), secret).ok).toBe(false);
  }
  expect(parseAdmissionTarget({...target(), principal: ANONYMOUS_PRINCIPAL}).principal).toEqual(ANONYMOUS_PRINCIPAL);
  expect(() => parseAdmissionTarget({...target(), principal: {...ANONYMOUS_PRINCIPAL, keyId: 'key'}})).toThrow();
});
test('another plugin identity cannot satisfy a protector that did not delegate', async () => {
  const h = new DataAdmissionHost({authorizeWorker: () => 'active', catalogHash: () => catalogHash,
    loadPlugin: async entry => ({createIngress: () => ({
      bodyRequirements: () => ({request:'none' as const}), plan: () => ({snapshot:null}),
      resolveIdentity: () => entry === 'authenticated' ? principal : ANONYMOUS_PRINCIPAL,
    })}),
  });
  try {
    await h.publish({version:1, plugins:['guard', 'authenticated'].map(name => ({name, entry:name, catalogHash, policy:null})),
      routeRequirements:[{plugin:'guard', routeIds:['route']}]});
    expect(() => h.inspect({...target(), entryRouteId:'public', internalDispatch:{plugin:'router', targetType:'route'}}, worker))
      .toThrow('route_protection_unavailable');
  } finally { h.dispose(); }
});
test('delegated preview proof and grant are bound to the request and dispatch', async () => {
  const h = host();
  const policy = {...access(), routeDispatchAllowlist: {route:['public']}};
  await h.publish({version:1, plugins:[accessPlugin(policy)], routeRequirements:[{plugin:'key-access', routeIds:['route']}]});
  const secret = generateWorkerTransportSecret();
  const identity = {role:'ingress' as const, process_instance_id:randomUUID(), boot_nonce:randomUUID()};
  const observationKey = crypto.getRandomValues(new Uint8Array(32));
  const server = Bun.serve({hostname:'127.0.0.1', port:0, fetch:createDataAdmissionRpcServer({host:h, observationKey, transportSecret:secret, identity, authorizeWorker:()=> 'active'})});
  try {
    const rpc = createSignedWorkerRpcClient({transportSecret:secret, worker, expectedServer:identity, url:`http://127.0.0.1:${server.port}${DATA_ADMISSION_RPC_PATH}`});
    const request = {...target(), principal:ANONYMOUS_PRINCIPAL, entryRouteId:'public', internalDispatch:{plugin:'router', targetType:'route' as const}};
    const {admissionProof, version} = await rpc('preview', request) as {admissionProof: import('../../src/data-admission/rpc').InternalAnonymousProof; version:number};
    expect(verifyInternalAnonymousAdmission(observationKey, worker, request, admissionProof)).toBe(true);
    expect(verifyInternalAnonymousAdmission(observationKey, {...worker, worker_slot:1}, request, admissionProof)).toBe(false);
    expect(verifyInternalAnonymousAdmission(observationKey, worker, request, {...admissionProof, policyVersion:version + 1})).toBe(false);
    expect(verifyInternalAnonymousAdmission(observationKey, worker, request, {...admissionProof, expires:0})).toBe(false);
    const changed = {...request, internalDispatch:{...request.internalDispatch, plugin:'different'}};
    expect(verifyInternalAnonymousAdmission(observationKey, worker, changed, admissionProof)).toBe(false);
    expect(() => h.admit(changed, worker, false, version)).toThrow('admission_preview_changed');
    expect(h.admit(request, worker, false, version).principal).toEqual(ANONYMOUS_PRINCIPAL);
    expect(() => h.beforeAttempt(changed, worker)).toThrow('admission_identity_mismatch');
  } finally { await server.stop(true); h.dispose(); }
});
test('worker prepare uses effective anonymous identity and publication changes cancel and retry before atomic debit', async () => {
  let plans = 0, prepared = 0, cancelled = 0;
  const h = new DataAdmissionHost({authorizeWorker: () => 'active', catalogHash: () => catalogHash, loadPlugin: async () => ({createIngress: () => ({ bodyRequirements() { return Object.freeze({ request: 'none' }); },plan(_t, _p, state) {plans++; return {state: Number(state ?? 0)+1, snapshot: true};}})})});
  const plugins = [{name: 'test', entry: 'test', catalogHash, policy: null}]; await h.publish({version: 1, plugins});
  const secret = generateWorkerTransportSecret(), identity = {role: 'ingress' as const, process_instance_id: randomUUID(), boot_nonce: randomUUID()};
  const observationKey = crypto.getRandomValues(new Uint8Array(32));
  const server = Bun.serve({hostname: '127.0.0.1', port: 0, fetch: createDataAdmissionRpcServer({host: h, observationKey, transportSecret: secret, identity, authorizeWorker: () => 'active'})});
  try {
    const rpc = createSignedWorkerRpcClient({transportSecret: secret, worker, expectedServer: identity, url: `http://127.0.0.1:${server.port}${DATA_ADMISSION_RPC_PATH}`});
    setWorkerAdmissionSession({admission: rpc}); const t = target();
    const admission = new WorkerRequestAdmission([{pluginName: 'test', async prepareAdmissionAttempt({target}) {expect(target.principal).toEqual(ANONYMOUS_PRINCIPAL); prepared++; if (prepared === 1) await h.publish({version: 2, plugins}); return {async cancel() {cancelled++;}};}}], t, async () => {throw new Error('unused budget RPC');});
    await admission.prepare({...t, body: {}}, new AbortController().signal);
    expect(prepared).toBe(2); expect(cancelled).toBe(1); expect(plans).toBe(3);
    const response = {...t, requestId: randomUUID(), attemptId: randomUUID()};
    const observed = await rpc('observed-attempt', {connectionId: t.requestId, target: response}) as {
      proofs: {test: import('../../src/data-admission/rpc').ObservationProof}
    };
    const scope = {worker, target: {...response, principal: ANONYMOUS_PRINCIPAL}, plugin: 'test', snapshot: true};
    const proof = observed.proofs.test;
    expect(verifyObservation(observationKey, scope, proof)).toBe(true);
    expect(verifyObservation(observationKey, {...scope, worker: {...worker, worker_slot: 1}}, proof)).toBe(false);
    expect(verifyObservation(observationKey, {...scope, target: response}, proof)).toBe(false);
    expect(verifyObservation(observationKey, {...scope, snapshot: false}, proof)).toBe(false);
    expect(verifyObservation(observationKey, {...scope, plugin: 'other'}, proof)).toBe(false);
    expect(verifyObservation(observationKey, scope, {...proof, connectionId: randomUUID()})).toBe(false);
    expect(verifyObservation(observationKey, scope, {...proof, expires: 0})).toBe(false);
    h.freeze(); expect(() => h.admit(target(), worker)).toThrow('admission_state_unavailable'); expect(h.beforeAttempt(t, worker).version).toBe(2);
  } finally {setWorkerAdmissionSession(null); await server.stop(true);}
});
type PipelineOptions = {
  endpointHeaders?: {add?: Record<string, string>; replace?: Record<string, string>};
  beforeDispatch?: (host: InstanceType<typeof DataAdmissionHost>, principal: DataPrincipal | undefined) => Promise<void>;
  logging?: RequestLoggerDependencies;
};
async function pipeline(run: (ctx: {host: InstanceType<typeof DataAdmissionHost>; send: (path?: string, authorization?: string, body?: ReadableStream<Uint8Array>) => Promise<Response>; calls: () => number; headers: () => string | null; forward: (request: Request) => Promise<Response>; settled: () => Promise<unknown[]>}) => Promise<void>, upstreamFetch?: (request: Request, count: number, host: InstanceType<typeof DataAdmissionHost>) => Response | Promise<Response>, retry = false, options: PipelineOptions = {}) {
  const secret = generateWorkerTransportSecret(), identity = {role: 'ingress' as const, process_instance_id: randomUUID(), boot_nonce: randomUUID()};
  const h = host(); await h.publish({version: 1, plugins: [accessPlugin()], routeRequirements: [{plugin: 'key-access', routeIds: ['route', 'other']}]});
  let calls = 0, auth: string | null = null;
  const upstream = Bun.serve({hostname: '127.0.0.1', port: 0, async fetch(request) {calls++; auth = request.headers.get('authorization'); return upstreamFetch?.(request, calls, h) ?? Response.json({ok: true});}});
  const rpcServer = Bun.serve({hostname: '127.0.0.1', port: 0, fetch: createDataAdmissionRpcServer({host: h, transportSecret: secret, identity, authorizeWorker: () => 'active'})});
  const registry = new ScopedPluginRegistry(fileURLToPath(new URL('../../../../plugins', import.meta.url)));
  await registry.initializeFromConfig({plugins: [{name: 'key-access', path: fileURLToPath(new URL('../../../../plugins/key-access/server/index.ts', import.meta.url))}]}); setScopedPluginRegistry(registry);
  if (options.logging) registerRequestLogs(registry.getGatewayHooks());
  if (options.beforeDispatch) registry.getGatewayHooks().onGatewayDispatch.tapPromise({name:'fixture.publish',stage:-100}, async input => {
    await options.beforeDispatch!(h, input.principal);
    return undefined;
  });
  const completions: Promise<unknown>[] = [];
  const config = {services: [{id: 'service', name: 'shared', endpoints: [{id: 'up', target: `http://127.0.0.1:${upstream.port}`, request: {headers: options.endpointHeaders}}]}], routes: ['route', 'public', 'other'].map(id => ({id, path: '/'+id, service_references:[{id:'ref-'+('shared'),service_id:'service',position:0,weight:100,priority:1,is_disabled:false}], auth: {enabled: false}, ...(retry ? {retry: {enabled: true, max_retries: 1, retry_on: [503]}} : {})}))} as AppConfig;
  const server = Bun.serve({hostname: '127.0.0.1', port: 0, async fetch(request) {const restored = restoreWorkerTransportRequest(request, secret); return restored.ok ? handleRequest(restored.request, config, {logging:options.logging, onCompletion: completion => completions.push(completion)}) : new Response(null, {status: restored.status});}});
  const forward = createPublicRequestForwarder({admission: localAdmissionSelector(() => servingWorker(0, server.port!)), transportSecret: secret, authenticate: h.authenticate.bind(h)});
  const send = (path = 'route', authorization = `Bearer ${token}`, body?: ReadableStream<Uint8Array>) => forward(new Request('http://public/'+path+'/chat/completions', {method: 'POST', headers: {'content-type': 'application/json', ...(authorization ? {authorization} : {})}, body: body ?? JSON.stringify({model: 'm'})}));
  setWorkerAdmissionSession({admission: createSignedWorkerRpcClient({transportSecret: secret, worker, expectedServer: identity, url: `http://127.0.0.1:${rpcServer.port}${DATA_ADMISSION_RPC_PATH}`})});
  try {await run({host: h, send, calls: () => calls, headers: () => auth, forward, settled: () => Promise.all(completions)});} finally {setWorkerAdmissionSession(null); await upstream.stop(true); await rpcServer.stop(true); await server.stop(true); setScopedPluginRegistry(null); await registry.destroy(); h.dispose();}
}
test('actual public forwarder and worker permit anonymous/invalid Key on public route and enforce protected scopes', async () => {
  await pipeline(async ({send, calls, headers}) => {
    expect((await send('public', '')).status).toBe(200); expect(headers()).toBeNull();
    expect((await send('public', 'Bearer invalid')).status).toBe(200); expect(headers()).toBe('Bearer invalid');
    expect((await send('public')).status).toBe(200); expect(headers()).toBe(`Bearer ${token}`);
    expect((await send('route', '')).status).toBe(401); expect((await send('other')).status).toBe(403);
    expect((await send()).status).toBe(200); expect(calls()).toBe(4); expect(headers()).toBeNull();
  });
});
test('actual public forwarder and worker pass upstream Authorization through without access control', async () => {
  await pipeline(async ({host, send, headers}) => {
    await host.publish({version: 2, plugins: []});
    expect((await send('public', 'Basic upstream-credential')).status).toBe(200);
    expect(headers()).toBe('Basic upstream-credential');
  });
});
const raw = (name: string): CredentialExtractor => ({kind:'header', name, format:'raw'});
const query: CredentialExtractor = {kind:'query', name:'key'};
const configuredAccess = (extractors: CredentialExtractor[], stripMatched = true): AccessPublication => ({
  ...access(), routeAuth:{route:{extractors, stripMatched}},
});
const carrierRequest = (headers: Record<string, string>, search = '', route = 'route') =>
  new Request(`http://public/${route}/chat/completions${search}`, {
    method:'POST', headers:{'content-type':'application/json', ...headers}, body:JSON.stringify({model:'m'}),
  });

test('configured Gemini, custom and query credentials are stripped without touching independent upstream auth', async () => {
  const gemini = 'x-goog-api-key', custom = 'x-client-access';
  const upstreamAuth = 'Bearer provider-fixture';
  await pipeline(async ({host, forward, calls}) => {
    const cases: {extractor: CredentialExtractor; headers: Record<string, string>; search: string}[] = [
      {extractor:raw(gemini), headers:{[gemini]:token}, search:'?keep=1'},
      {extractor:raw(custom), headers:{[custom]:token}, search:'?keep=1'},
      {extractor:query, headers:{}, search:`?key=${token}&keep=1`},
    ];
    for (const [index, {extractor, headers, search}] of cases.entries()) {
      const request = () => carrierRequest({authorization:upstreamAuth, ...headers}, search);
      const denied = await forward(request());
      expect(denied.status).toBe(401); await denied.text(); expect(calls()).toBe(index);
      await host.publish({version:index+2, plugins:[accessPlugin(configuredAccess([extractor]))]});
      const accepted = await forward(request());
      expect(accepted.status).toBe(200);
      expect(await accepted.json()).toEqual({gemini:null, custom:null, key:null, keep:'1', authorization:upstreamAuth});
    }
    await host.publish({version:5, plugins:[accessPlugin(configuredAccess([raw(custom)], false))]});
    const kept = await forward(carrierRequest({[custom]:token}));
    expect(kept.status).toBe(200); expect(await kept.json()).toMatchObject({custom:token});
    expect(calls()).toBe(4);
  }, request => {
    const params = new URL(request.url).searchParams;
    return Response.json({gemini:request.headers.get(gemini), custom:request.headers.get(custom), key:params.get('key'),
      keep:params.get('keep'), authorization:request.headers.get('authorization')});
  });
});

test.each(['replace', 'add'] as const)('endpoint %s sees the credential header after ingress stripping', async operation => {
  const name = 'x-goog-api-key';
  const upstreamKey = 'upstream-fixture';
  await pipeline(async ({host, forward, calls}) => {
    await host.publish({version:2, plugins:[accessPlugin(configuredAccess([raw(name)]))]});
    const response = await forward(carrierRequest({[name]:token}));
    expect(response.status).toBe(200); expect(await response.json()).toEqual({credential:operation === 'add' ? upstreamKey : null});
    expect(calls()).toBe(1);
    if (operation === 'replace') {
      await host.publish({version:3, plugins:[accessPlugin(configuredAccess([raw(name)], false))]});
      const replaced = await forward(carrierRequest({[name]:token}));
      expect(replaced.status).toBe(200); expect(await replaced.json()).toEqual({credential:upstreamKey});
      expect(calls()).toBe(2);
    }
  }, request => Response.json({credential:request.headers.get(name)}), false, {endpointHeaders:{[operation]:{[name]:upstreamKey}}});
});

test.each(['strip', 'extractor'] as const)('publication changing %s between early inspection and admission prevents upstream send', async change => {
  const extractor = raw('x-client-access');
  const next = configuredAccess(change === 'strip' ? [extractor] : [extractor, query]);
  let publications = 0;
  await pipeline(async ({host, forward, calls}) => {
    await host.publish({version:2, plugins:[accessPlugin(configuredAccess([extractor], false))]});
    const response = await forward(carrierRequest({[extractor.name]:token}));
    expect(response.status).toBe(409); expect(await response.json()).toMatchObject({error:'admission_policy_changed'});
    expect(publications).toBe(1); expect(calls()).toBe(0);
  }, undefined, false, {beforeDispatch: async (host, effective) => {
    expect(effective).toEqual(principal);
    publications++;
    await host.publish({version:3, plugins:[accessPlugin(next)]});
  }});
});

test('overflow of bounded credential evidence rejects protected requests but leaves public requests anonymous', async () => {
  const extractors = Array.from({length:9}, (_, index) => raw(`x-access-${index}`));
  const headers = Object.fromEntries(extractors.map(({name}) => [name, token]));
  const routed: unknown[] = [];
  await pipeline(async ({host, forward, calls}) => {
    const value = configuredAccess(extractors.slice(0, 8));
    value.routeAuth!.other = {extractors:extractors.slice(8), stripMatched:true};
    await host.publish({version:2, plugins:[accessPlugin(value)]});
    const protectedResponse = await forward(carrierRequest(headers));
    expect(protectedResponse.status).toBe(401); await protectedResponse.text(); expect(calls()).toBe(0);
    const publicResponse = await forward(carrierRequest(headers, '', 'public'));
    expect(publicResponse.status).toBe(200); await publicResponse.text();
    expect(routed).toEqual([ANONYMOUS_PRINCIPAL]); expect(calls()).toBe(1);
  }, undefined, false, {beforeDispatch:async (_host, effective) => {routed.push(effective);}});
});

test('persisted request headers redact matched carriers and key values in ordinary headers', async () => {
  const {HeaderStorageManager} = await import('../../src/logger/header-storage');
  const headerStorage = new HeaderStorageManager({}, dataPlaneRuntime.dataPlaneHeaderLogDir);
  const {readdir} = await import('node:fs/promises');
  const name = 'x-client-access';
  await pipeline(async ({host, forward, settled}) => {
    await host.publish({version:2, plugins:[accessPlugin(configuredAccess([raw(name)], false))]});
    const response = await forward(carrierRequest({[name]:token, 'x-echo-context':`label ${token}`, 'x-visible-context':'plain'}));
    expect(response.status).toBe(200); await response.text(); await settled();
    const entries = await readdir(dataPlaneRuntime.dataPlaneHeaderLogDir, {recursive:true});
    for (const type of ['original-request', 'request']) {
      const files = entries.filter(entry => entry.split('/').at(-1)?.startsWith(`${type}-`) && entry.endsWith('.json'));
      expect(files).toHaveLength(1);
      expect(await headerStorage.load(files[0]!.slice(0, -5))).toMatchObject({
        [name]:'[REDACTED]', 'x-echo-context':'[REDACTED]', 'x-visible-context':'plain',
      });
    }
  }, undefined, false, {logging:{accessLogWriter:requestLogWriter, headerStorage}});
});

test('actual slow body admission rejects revoked credential; accepted retry retains original grant', async () => {
  await pipeline(async ({host, send, calls}) => {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({start(c) {controller = c; c.enqueue(new TextEncoder().encode('{"model":'));}});
    const pending = send('route', `Bearer ${token}`, body);
    const revoked = access(); revoked.credentials[0]!.revokedAt = Date.now(); revoked.credentials[0]!.credentialVersion++;
    await host.publish({version: 2, plugins: [accessPlugin(revoked)]}); controller.enqueue(new TextEncoder().encode('"m"}')); controller.close();
    expect((await pending).status).toBe(401); expect(calls()).toBe(0);
  });
  await pipeline(async ({send, calls}) => {expect((await send()).status).toBe(200); expect(calls()).toBe(2);}, async (_req, count, h) => {
    if (count === 1) {const revoked = access(); revoked.credentials[0]!.revokedAt = Date.now(); revoked.credentials[0]!.credentialVersion++; await h.publish({version: 2, plugins: [accessPlugin(revoked)]}); return new Response('retry', {status: 503});}
    return Response.json({ok: true});
  }, true);
});
test('actual accepted stream continues after revocation while next protected request is denied', async () => {
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  await pipeline(async ({send, host, calls}) => {
    const response = await send(); expect(response.status).toBe(200);
    const revoked = access(); revoked.credentials[0]!.revokedAt = Date.now(); revoked.credentials[0]!.credentialVersion++;
    await host.publish({version: 2, plugins: [accessPlugin(revoked)]}); expect((await send()).status).toBe(401);
    stream.enqueue(new TextEncoder().encode('data: done\n\n')); stream.close(); expect(await response.text()).toContain('done'); expect(calls()).toBe(1);
  }, () => new Response(new ReadableStream({start(controller) {stream = controller; controller.enqueue(new TextEncoder().encode('data: start\n\n'));}}), {headers: {'content-type': 'text/event-stream'}}));
});
test('preview pins admission month while final protected credential expiration uses current clock', async () => {
  let now = Date.UTC(2026, 9, 31, 23, 59, 59, 999);
  const h = new DataAdmissionHost({clock: () => now, authorizeWorker: () => 'active', catalogHash: () => catalogHash,
    loadPlugin: async entry => ({createIngress: entry === 'access' ? accessIngress : () => ({bodyRequirements() { return Object.freeze({ request: 'none' }); }, plan(t) {return {snapshot: {month: new Date(t.now).toISOString().slice(0, 7)}};}})})});
  const plugins = [accessPlugin(), {name: 'opaque', entry: 'opaque', catalogHash, policy: null}];
  await h.publish({version: 1, plugins}); const t = target(h), preview = h.admit(t, worker, true); now += 2;
  expect(h.admit(t, worker, false, preview.version).snapshots).toEqual(preview.snapshots);
  const expiring = access(); expiring.credentials[0]!.expiresAt = now+1;
  await h.publish({version: 2, plugins: [accessPlugin(expiring)]}); const next = target(h); h.admit(next, worker, true); now += 2;
  expect(() => h.admit(next, worker, false, 2)).toThrow('unauthorized');
});
test('lost final-decision ACK replays exact signed operation without duplicate plugin debit', async () => {
  let plans = 0;
  const h = new DataAdmissionHost({authorizeWorker: () => 'active', catalogHash: () => catalogHash,
    loadPlugin: async () => ({createIngress: () => ({ bodyRequirements() { return Object.freeze({ request: 'none' }); },plan(_t, _p, state) {plans++; return {state: Number(state ?? 0)+1, snapshot: null};}})})});
  await h.publish({version: 1, plugins: [{name: 'rate', entry: 'rate', catalogHash, policy: null}]});
  const secret = generateWorkerTransportSecret(), identity = {role: 'ingress' as const, process_instance_id: randomUUID(), boot_nonce: randomUUID()};
  const server = Bun.serve({hostname: '127.0.0.1', port: 0, fetch: createDataAdmissionRpcServer({host: h, transportSecret: secret, identity, authorizeWorker: () => 'active'})});
  let lost = false;
  const client = createSignedWorkerRpcClient({transportSecret: secret, worker, expectedServer: identity, url: `http://127.0.0.1:${server.port}${DATA_ADMISSION_RPC_PATH}`, fetch: async (input, init) => {
    const response = await fetch(input, init);
    if (!lost && JSON.parse(String(init?.body)).proof.body.policy_id === 'admit') {lost = true; await response.text(); throw new Error('ACK lost');}
    return response;
  }});
  try {const t = target(), preview = await client('preview', t) as {version: number}; await client('admit', {target: t, version: preview.version}); expect(lost).toBe(true); expect(plans).toBe(2);}
  finally {await server.stop(true);}
});
test.each([false, true])('throwing request-log trace preserves signed result, errors and attempts (retry=%s)', async retry => {
  const secret = generateWorkerTransportSecret(), identity = {role: 'ingress' as const, process_instance_id: randomUUID(), boot_nonce: randomUUID()};
  let authorized = 0, calls = 0;
  const server = Bun.serve({hostname: '127.0.0.1', port: 0, fetch: createSignedWorkerRpcServer({
    transportSecret: secret, identity, authorizeWorker() { authorized++; return 'active'; },
    handle(operation) { expect(operation).toBe('request-log-active'); return true; },
  })});
  const failure = new Error('original transport failure');
  let mode: 'success' | 'transport' | 'identity' = 'success';
  const traceStages: string[] = [];
  const trace = (stage: string) => { traceStages.push(stage); throw new Error('diagnostic failure'); };
  const client = createSignedWorkerRpcClient({transportSecret: secret, worker, expectedServer: identity,
    url: `http://127.0.0.1:${server.port}${DATA_ADMISSION_RPC_PATH}`, retry, fetch: async (input, init) => {
      calls++;
      if (mode === 'transport') throw failure;
      const response = await fetch(input, init);
      if (mode === 'identity') {
        const envelope = await response.json() as { mac: string };
        envelope.mac = '';
        return Response.json(envelope);
      }
      return response;
    }});
  try {
    expect(await client('request-log-active', null, undefined, trace)).toBe(true);
    expect(calls).toBe(1); expect(authorized).toBe(1);
    expect(traceStages).toContain('rpc-verify-end');
    expect(traceStages.at(-1)).toBe('rpc-end');
    calls = 0; mode = 'transport';
    await expect(client('request-log-active', null, undefined, trace)).rejects.toBe(failure);
    expect(calls).toBe(retry ? 2 : 1); expect(authorized).toBe(1);
    calls = 0; mode = 'identity';
    await expect(client('request-log-active', null, undefined, trace)).rejects.toThrow('RPC response identity mismatch');
    expect(calls).toBe(retry ? 2 : 1); expect(authorized).toBe(retry ? 3 : 2);
  } finally { await server.stop(true); }
});
test('the signed request-log deadline outlives the per-attempt timeout it is given', async () => {
  const secret = generateWorkerTransportSecret(), identity = {role: 'ingress' as const, process_instance_id: randomUUID(), boot_nonce: randomUUID()};
  const deadlines: number[] = [];
  let signedAt = 0;
  const server = Bun.serve({hostname: '127.0.0.1', port: 0, fetch: createSignedWorkerRpcServer({
    transportSecret: secret, identity, authorizeWorker() { return 'active'; },
    handle(operation) { expect(operation).toBe('request-log-active'); return true; },
  })});
  const bounded = (attemptTimeoutMs?: number) => createSignedWorkerRpcClient({transportSecret: secret, worker, expectedServer: identity,
    url: `http://127.0.0.1:${server.port}${DATA_ADMISSION_RPC_PATH}`, ...(attemptTimeoutMs === undefined ? {} : {attemptTimeoutMs}),
    fetch: async (input, init) => {
      const proof = JSON.parse(String(init?.body)).proof as {deadline_at: number};
      deadlines.push(proof.deadline_at - signedAt);
      return fetch(input, init);
    }});
  try {
    signedAt = Date.now();
    expect(await bounded()('request-log-active', null)).toBe(true);
    // The default per-attempt timeout stays 1 s, so its original 2 s deadline is unchanged.
    expect(deadlines[0]).toBeGreaterThanOrEqual(2_000);
    signedAt = Date.now();
    expect(await bounded(2_000)('request-log-active', null)).toBe(true);
    // A widened attempt timeout must be strictly shorter than the signed deadline it travels under.
    expect(deadlines[1]).toBeGreaterThanOrEqual(2_500);
  } finally { await server.stop(true); }
});
test('worker-set changes gate new requests and existing grants retain retired plugin snapshots', async () => {
  let sequence = 1, currentWorker = worker;
  const replacement = {...worker, process_instance_id: randomUUID(), boot_nonce: randomUUID()};
  const h = new DataAdmissionHost({admissionSequence: () => sequence, authorizeWorker: w => w.process_instance_id === currentWorker.process_instance_id ? 'active' : 'retired', catalogHash: () => catalogHash,
    loadPlugin: async () => ({createIngress: () => ({ bodyRequirements() { return Object.freeze({ request: 'none' }); },plan() {return {snapshot: {upstream: 'up'}};}, beforeAttempt(t, snapshot) {return (snapshot as any).upstream === t.upstreamId ? null : {status: 403, error: 'old_scope'};}})})});
  await h.publish({version: 1, admissionSequence: 1, plugins: [{name: 'generic', entry: 'generic', catalogHash, policy: null}]}); const t = target(); h.admit(t, worker);
  await h.publish({version: 2, admissionSequence: 2, plugins: []}); expect(() => h.admit(target(), worker)).toThrow('admission_worker_set_changed'); sequence = 2; currentWorker = replacement;
  expect(h.admit(target(), replacement).snapshots).toEqual({}); expect(h.beforeAttempt(t, worker).snapshots.generic).toEqual({upstream: 'up'});
  expect(() => h.beforeAttempt({...t, upstreamId: 'elsewhere'}, worker)).toThrow('old_scope');
  const observed = {...t, requestId: randomUUID(), attemptId: randomUUID()};
  expect(h.beforeAttempt(observed, worker, t.requestId).requestId).toBe(observed.requestId);
  expect(() => h.beforeAttempt(observed, replacement, t.requestId)).toThrow('admission_identity_mismatch');
  expect(() => h.beforeAttempt(observed, worker)).toThrow('admission_grant_missing');
  h.release(t.requestId, worker);
  expect(() => h.beforeAttempt(observed, worker, t.requestId)).toThrow('admission_grant_missing');
});

test('separately bundled access plugin preserves 401 denial across artifact boundaries', async () => {
  const {mkdtemp,rm} = await import('node:fs/promises');
  const directory = await mkdtemp(join(tmpdir(), 'bungee-admission-artifact-'));
  try {
    const output = join(directory, 'ingress.js');
    const built = await Bun.build({entrypoints:[fileURLToPath(new URL('../../../../plugins/key-access/server/policy.ts', import.meta.url))],outdir:directory,naming:'ingress.js',target:'bun'});
    expect(built.success).toBe(true);
    const h = new DataAdmissionHost({authorizeWorker:()=> 'active',catalogHash:()=> catalogHash});
    await h.publish({version:1,plugins:[{...accessPlugin(),entry:output}]});
    try {h.admit({...target(),principal:ANONYMOUS_PRINCIPAL},worker);throw Error('unexpected admission');}
    catch(error) {expect(error).toMatchObject({status:401,code:'unauthorized'});}
    expect(h.admit(target(h),worker).principal).toEqual(principal);
  } finally {await rm(directory,{recursive:true,force:true});}
});

afterDataPlaneTests(() => dataPlaneRuntime.close());

test('anonymous durable admission uses sentinel scope freeze and beforeAttempt updates attempt snapshot', async () => {
  const h = new DataAdmissionHost({
    authorizeWorker: () => 'active',
    catalogHash: () => catalogHash,
    loadPlugin: async () => ({
      createIngress: () => ({
        bodyRequirements: () => ({ request: 'none' as const }),
        plan: t => ({ snapshot: { upstreamId: t.upstreamId } }),
        beforeAttempt: t => ({ snapshot: { upstreamId: t.upstreamId, failover: true } }),
      }),
    }),
  });
  await h.publish({ version: 1, plugins: [{ name: 'budget', entry: 'budget', catalogHash, policy: { rules: [] } }] });
  const t = { ...target(), principal: ANONYMOUS_PRINCIPAL, upstreamId: 'ep-1' };
  const grant = h.admit(t, worker);
  expect(grant.snapshots.budget).toEqual({ upstreamId: 'ep-1' });
  const failoverGrant = h.beforeAttempt({ ...t, attemptId: randomUUID(), upstreamId: 'ep-2' }, worker);
  expect(failoverGrant.snapshots.budget).toEqual({ upstreamId: 'ep-2', failover: true });
  // Original grant remains immutable for concurrent/previous attempts
  expect(grant.snapshots.budget).toEqual({ upstreamId: 'ep-1' });
  h.freezePluginKey('budget', '__anonymous__');
  expect(() => h.admit({ ...t, requestId: randomUUID() }, worker)).toThrow('plugin_state_unavailable');
  await h.publish({
    version: 2,
    plugins: [{ name: 'budget', entry: 'budget', catalogHash, policy: { rules: [] } }],
    unblock: [{ plugin: 'budget', keyId: '__anonymous__' }],
  });
  expect(h.admit({ ...t, requestId: randomUUID() }, worker).snapshots.budget).toEqual({ upstreamId: 'ep-1' });
});

test('signed access-only authorization enforces actual key scopes without planning or debiting and pins publication',async()=>{
  let plans=0;
  const h=new DataAdmissionHost({authorizeWorker:()=> 'active',catalogHash:()=>catalogHash,loadPlugin:async entry=>({createIngress:entry==='access'?accessIngress:()=>({bodyRequirements:()=>({request:'none' as const}),plan(){plans++;return {state:1,snapshot:true};}})})});
  const plugins=[accessPlugin(),{name:'counter',entry:'counter',catalogHash,policy:null}];
  await h.publish({version:1,plugins});
  const secret=generateWorkerTransportSecret(),identity={role:'ingress' as const,process_instance_id:randomUUID(),boot_nonce:randomUUID()};
  const server=Bun.serve({hostname:'127.0.0.1',port:0,fetch:createDataAdmissionRpcServer({host:h,transportSecret:secret,identity,authorizeWorker:()=> 'active'})});
  try{
    const rpc=createSignedWorkerRpcClient({transportSecret:secret,worker,expectedServer:identity,url:`http://127.0.0.1:${server.port}${DATA_ADMISSION_RPC_PATH}`});
    const t=target(h);
    expect(await rpc('authorize',{target:t,version:1})).toEqual({policyVersion:1});
    for(const denied of [{...t,routeId:'other'},{...t,model:'denied'},{...t,entryRouteId:'other'}]){
      expect(await rpc('inspect',denied)).toMatchObject({policyVersion:1});
      await expect(rpc('authorize',{target:denied,version:1})).rejects.toMatchObject({status:403,code:'key-access.scope_denied'});
    }
    expect(plans).toBe(0);
    expect(()=>h.beforeAttempt(t,worker)).toThrow('admission_grant_missing');
    await h.publish({version:2,plugins});
    await expect(rpc('authorize',{target:t,version:1})).rejects.toMatchObject({status:409,code:'admission_version_changed'});
    expect(plans).toBe(0);
  }finally{await server.stop(true);h.dispose();}
});

test('protected route rate_limit key_expression evaluates unstripped credentials for HTTP, dispatch, and WS while stripping upstream', async () => {
  const { setWorkerRateLimitClient } = await import('../../src/config-worker/rate-limit-provider');
  const { runGatewayWebSocket } = await import('../../src/gateway/runtime');
  const { resolveEffectiveRoute } = await import('../../src/gateway/routing-plugin');
  const { createWebSocketBridge, isWebSocketUpgradeRequest } = await import('../../src/websocket');
  const secret = generateWorkerTransportSecret();
  const identity = { role: 'ingress' as const, process_instance_id: randomUUID(), boot_nonce: randomUUID() };
  const h = host();
  const googleHeader = 'x-goog-api-key';
  const authPub: AccessPublication = {
    ...access(),
    protectedRouteIds: ['route', 'target', 'ws-auth', 'ws-google'],
    byKey: { key: { routes: ['route', 'target', 'ws-auth', 'ws-google'], models: null } },
    routeAuth: {
      route: { extractors: [{ kind: 'header', name: 'authorization', format: 'scheme', scheme: 'Bearer' }], stripMatched: true },
      target: { extractors: [raw(googleHeader)], stripMatched: true },
      'ws-auth': { extractors: [{ kind: 'header', name: 'authorization', format: 'scheme', scheme: 'Bearer' }], stripMatched: true },
      'ws-google': { extractors: [raw(googleHeader)], stripMatched: true },
    },
  };
  await h.publish({
    version: 1,
    plugins: [accessPlugin(authPub)],
    routeRequirements: [{ plugin: 'key-access', routeIds: ['route', 'target', 'ws-auth', 'ws-google'] }],
  });

  const debits: Array<{ routeId: string; key: string; keyExpression: string }> = [];
  const counts = new Map<string, number>();
  setWorkerRateLimitClient({
    async debit(input) {
      const keyValue = input.key.value;
      debits.push({ routeId: input.routeId, key: keyValue, keyExpression: input.keyExpression });
      const bucket = `${input.routeId}\0${keyValue}`;
      const next = (counts.get(bucket) ?? 0) + 1;
      counts.set(bucket, next);
      return next <= input.burst
        ? { allowed: true, reason: 'consumed', retry_after_ms: 0 }
        : { allowed: false, reason: 'rate_limited', retry_after_ms: 1_000 };
    },
  });

  const upstreamHttpHeaders: Array<{ auth: string | null; google: string | null }> = [];
  const upstreamWsHeaders: Array<{ path: string; auth: string | null; google: string | null }> = [];
  const upstream = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request, server) {
      if (isWebSocketUpgradeRequest(request)) {
        upstreamWsHeaders.push({
          path: new URL(request.url).pathname,
          auth: request.headers.get('authorization'),
          google: request.headers.get(googleHeader),
        });
        if (server.upgrade(request)) return;
        return new Response('upgrade failed', { status: 400 });
      }
      upstreamHttpHeaders.push({
        auth: request.headers.get('authorization'),
        google: request.headers.get(googleHeader),
      });
      return Response.json({ ok: true });
    },
    websocket: { message() {} },
  });
  const rpcServer = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: createDataAdmissionRpcServer({ host: h, transportSecret: secret, identity, authorizeWorker: () => 'active' }),
  });
  const registry = new ScopedPluginRegistry(fileURLToPath(new URL('../../../../plugins', import.meta.url)));
  await registry.initializeFromConfig({
    plugins: [{ name: 'key-access', path: fileURLToPath(new URL('../../../../plugins/key-access/server/index.ts', import.meta.url)) }],
  });
  setScopedPluginRegistry(registry);

  const dispatchSeenHeaders: Array<Record<string, string>> = [];
  let dispatchOverrideHeader: string | undefined;
  registry.getGatewayHooks().onGatewayDispatch.tapPromise({ name: 'fixture.rate-limit-dispatch', stage: -50 }, async input => {
    if (input.entry.id !== 'entry-dispatch') return undefined;
    dispatchSeenHeaders.push({ ...input.context.headers });
    const targetRoute = input.config.routes.find(item => item.id === 'target')!;
    if (dispatchOverrideHeader !== undefined) input.context.headers[googleHeader] = dispatchOverrideHeader;
    return {
      route: targetRoute,
      effective: resolveEffectiveRoute(input.config, targetRoute),
      context: input.context,
      entryRouteId: input.entry.id,
      target: { type: 'route', id: 'target' },
      pluginName: 'fixture',
    };
  });

  const config = {
    services: [{ id: 'service', name: 'shared', endpoints: [{ id: 'up', target: `http://127.0.0.1:${upstream.port}` }] }],
    routes: [
      {
        id: 'route',
        path: '/route',
        service_references: [{ id: 'ref-route', service_id: 'service', position: 0, weight: 100, priority: 1, is_disabled: false }],
        rate_limit: { enabled: true, requests_per_second: 1, burst: 1, key_expression: '{{ headers.authorization }}' },
      },
      {
        id: 'target',
        path: '/target',
        service_references: [{ id: 'ref-target', service_id: 'service', position: 0, weight: 100, priority: 1, is_disabled: false }],
        rate_limit: { enabled: true, requests_per_second: 1, burst: 1, key_expression: "{{ headers['x-goog-api-key'] }}" },
      },
      {
        id: 'entry-dispatch',
        path: '/entry-dispatch',
        service_references: [{ id: 'ref-entry', service_id: 'service', position: 0, weight: 100, priority: 1, is_disabled: false }],
      },
      {
        id: 'ws-auth',
        path: '/ws-auth',
        websocket: { enabled: true },
        path_rewrite: { '^/ws-auth': '/rewritten' },
        service_references: [{ id: 'ref-ws-auth', service_id: 'service', position: 0, weight: 100, priority: 1, is_disabled: false }],
        rate_limit: { enabled: true, requests_per_second: 1, burst: 1, key_expression: '{{ headers.authorization + ":" + url.pathname }}' },
      },
      {
        id: 'ws-google',
        path: '/ws-google',
        websocket: { enabled: true },
        service_references: [{ id: 'ref-ws-google', service_id: 'service', position: 0, weight: 100, priority: 1, is_disabled: false }],
        rate_limit: { enabled: true, requests_per_second: 1, burst: 1, key_expression: "{{ headers['x-goog-api-key'] }}" },
      },
    ],
  } as AppConfig;

  const bridge = createWebSocketBridge({ closeTimeoutMs: 200 });
  const wsCompletions = new Set<Promise<void>>();
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    websocket: bridge.websocket,
    async fetch(request, srv) {
      const restored = restoreWorkerTransportRequest(request, secret);
      if (!restored.ok) return new Response(null, { status: restored.status });
      if (isWebSocketUpgradeRequest(request)) {
        const result = await runGatewayWebSocket({
          request: restored.request,
          nativeRequest: request,
          server: srv,
          config,
          bridge,
          servingRevision: 1,
          retain(promise) { wsCompletions.add(promise); void promise.finally(() => wsCompletions.delete(promise)); },
        });
        return result.response;
      }
      return handleRequest(restored.request, config, { servingRevision: 1 });
    },
  });

  const forward = createPublicRequestForwarder({
    admission: localAdmissionSelector(() => servingWorker(0, server.port!)),
    transportSecret: secret,
    authenticate: h.authenticate.bind(h),
  });
  setWorkerAdmissionSession({
    admission: createSignedWorkerRpcClient({
      transportSecret: secret,
      worker,
      expectedServer: identity,
      url: `http://127.0.0.1:${rpcServer.port}${DATA_ADMISSION_RPC_PATH}`,
    }),
  });

  const openWs = (path: string, headers: Record<string, string>) => new Promise<{ status: number; socket?: WebSocket }>((resolve) => {
    const req = new Request(`http://public${path}`, { headers });
    const authResult = h.authenticate(req);
    const wireHeaders = privateRequestHeaders(req, secret, '127.0.0.1', {
      requestId: randomUUID(),
      principal: authResult.principal,
      ...(authResult.authentication ? { authentication: authResult.authentication } : {}),
    });
    const initHeaders: Record<string, string> = {};
    wireHeaders.forEach((value, key) => { initHeaders[key] = value; });
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}${path}`, { headers: initHeaders } as any);
    ws.onopen = () => resolve({ status: 101, socket: ws });
    ws.onerror = async () => {
      // Probe rejected upgrade status directly with the same signed private headers.
      resolve({ status: -1 });
    };
  });

  const probeWsHandshakeStatus = async (path: string, headers: Record<string, string>): Promise<number> => {
    const http = await import('node:http');
    const req = new Request(`http://public${path}`, {
      headers: {
        upgrade: 'websocket',
        connection: 'Upgrade',
        'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
        'sec-websocket-version': '13',
        ...headers,
      },
    });
    const authResult = h.authenticate(req);
    const wireHeaders = privateRequestHeaders(req, secret, '127.0.0.1', {
      requestId: randomUUID(),
      principal: authResult.principal,
      ...(authResult.authentication ? { authentication: authResult.authentication } : {}),
    });
    const rawHeaders: Record<string, string> = {};
    wireHeaders.forEach((value, key) => { rawHeaders[key] = value; });
    rawHeaders.upgrade = 'websocket';
    rawHeaders.connection = 'Upgrade';
    rawHeaders['sec-websocket-key'] = 'dGhlIHNhbXBsZSBub25jZQ==';
    rawHeaders['sec-websocket-version'] = '13';
    return new Promise<number>((resolve, reject) => {
      const clientReq = http.request({
        host: '127.0.0.1',
        port: server.port,
        path,
        method: 'GET',
        headers: rawHeaders,
      }, res => {
        res.resume();
        res.on('end', () => resolve(res.statusCode ?? 0));
      });
      clientReq.on('upgrade', (_res, socket) => { socket.destroy(); resolve(101); });
      clientReq.on('error', reject);
      clientReq.end();
    });
  };

  try {
    // 1. Direct protected HTTP route with {{ headers.authorization }}
    const r1 = await forward(carrierRequest({ authorization: `Bearer ${token}` }, '', 'route'));
    expect(r1.status).toBe(200);
    await r1.text();
    const r2 = await forward(carrierRequest({ authorization: `Bearer ${token}` }, '', 'route'));
    expect(r2.status).toBe(429);
    await r2.text();
    expect(upstreamHttpHeaders).toEqual([{ auth: null, google: null }]);

    // 2. Direct protected HTTP route with custom {{ headers['x-goog-api-key'] }}
    const g1 = await forward(carrierRequest({ [googleHeader]: token }, '', 'target'));
    expect(g1.status).toBe(200);
    await g1.text();
    const g2 = await forward(carrierRequest({ [googleHeader]: token }, '', 'target'));
    expect(g2.status).toBe(429);
    await g2.text();
    expect(upstreamHttpHeaders).toHaveLength(2);
    expect(upstreamHttpHeaders[1]).toEqual({ auth: null, google: null });

    // 3. Dispatched HTTP route (public entry -> protected target with custom header) restores stripped header for target rate limit
    counts.clear();
    const d1 = await forward(carrierRequest({ [googleHeader]: token }, '', 'entry-dispatch'));
    expect(d1.status).toBe(200);
    await d1.text();
    const d2 = await forward(carrierRequest({ [googleHeader]: token }, '', 'entry-dispatch'));
    expect(d2.status).toBe(429);
    await d2.text();
    expect(upstreamHttpHeaders).toHaveLength(3);
    expect(upstreamHttpHeaders[2]).toEqual({ auth: null, google: null });

    const delegatedPolicy = {...authPub, routeDispatchAllowlist: {target: ['entry-dispatch']}};
    const sendDelegated = (header: string) => forward(carrierRequest({[googleHeader]: header}, '', 'entry-dispatch'));
    await h.publish({version: 2, plugins: [accessPlugin(delegatedPolicy)], routeRequirements: [{plugin:'key-access', routeIds:authPub.protectedRouteIds}]});
    counts.clear();
    const external = await sendDelegated('upstream-only');
    expect(external.status).toBe(200);
    await external.text();
    expect(upstreamHttpHeaders.at(-1)?.google).toBe('upstream-only');
    const delegated = await sendDelegated(token);
    expect(delegated.status).toBe(200);
    await delegated.text();
    expect(upstreamHttpHeaders.at(-1)?.google).toBeNull();
    const limited = await sendDelegated(token);
    expect(limited.status).toBe(429);
    await limited.text();

    // 4. Protected entry dispatching to target where dispatch hook writes a new value for the stripped header:
    //    rate limit must NOT overwrite the dispatch hook's header.
    counts.clear();
    const entryProtectedPub: AccessPublication = {
      ...authPub,
      protectedRouteIds: [...authPub.protectedRouteIds, 'entry-dispatch'],
      byKey: { key: { routes: ['route', 'target', 'ws-auth', 'ws-google', 'entry-dispatch'], models: null } },
      routeAuth: {
        ...authPub.routeAuth,
        'entry-dispatch': { extractors: [raw(googleHeader)], stripMatched: true },
      },
    };
    await h.publish({
      version: 3,
      plugins: [accessPlugin(entryProtectedPub)],
      routeRequirements: [{ plugin: 'key-access', routeIds: ['route', 'target', 'ws-auth', 'ws-google', 'entry-dispatch'] }],
    });
    dispatchSeenHeaders.length = 0;
    dispatchOverrideHeader = 'dispatch-rewritten-key';
    const d3 = await forward(carrierRequest({ [googleHeader]: token }, '', 'entry-dispatch'));
    expect(d3.status).toBe(200);
    await d3.text();
    expect(dispatchSeenHeaders[0]?.[googleHeader]).toBeUndefined();
    expect(debits.at(-1)).toMatchObject({ routeId: 'target', key: 'dispatch-rewritten-key' });
    dispatchOverrideHeader = undefined;

    // 5. Protected WS handshake with {{ headers.authorization + ":" + url.pathname }} (preserving path_rewrite) and {{ headers['x-goog-api-key'] }}
    const ws1 = await openWs('/ws-auth/chat', { authorization: `Bearer ${token}` });
    expect(ws1.status).toBe(101);
    ws1.socket?.close();
    expect(await probeWsHandshakeStatus('/ws-auth/chat', { authorization: `Bearer ${token}` })).toBe(429);
    expect(debits.filter(entry => entry.routeId === 'ws-auth')).toEqual([
      { routeId: 'ws-auth', key: `Bearer ${token}:/rewritten/chat`, keyExpression: '{{ headers.authorization + ":" + url.pathname }}' },
      { routeId: 'ws-auth', key: `Bearer ${token}:/rewritten/chat`, keyExpression: '{{ headers.authorization + ":" + url.pathname }}' },
    ]);
    expect(upstreamWsHeaders[0]).toEqual({ path: '/rewritten/chat', auth: null, google: null });

    const ws2 = await openWs('/ws-google/chat', { [googleHeader]: token });
    expect(ws2.status).toBe(101);
    ws2.socket?.close();
    expect(await probeWsHandshakeStatus('/ws-google/chat', { [googleHeader]: token })).toBe(429);
    expect(upstreamWsHeaders[1]).toEqual({ path: '/ws-google/chat', auth: null, google: null });
    expect(debits.filter(entry => entry.routeId === 'ws-google')).toEqual([
      { routeId: 'ws-google', key: token, keyExpression: "{{ headers['x-goog-api-key'] }}" },
      { routeId: 'ws-google', key: token, keyExpression: "{{ headers['x-goog-api-key'] }}" },
    ]);
  } finally {
    setWorkerRateLimitClient(null);
    setWorkerAdmissionSession(null);
    await bridge.stop();
    await Promise.allSettled([...wsCompletions]);
    await server.stop(true);
    await rpcServer.stop(true);
    await upstream.stop(true);
    setScopedPluginRegistry(null);
    await registry.destroy();
    h.dispose();
  }
});
