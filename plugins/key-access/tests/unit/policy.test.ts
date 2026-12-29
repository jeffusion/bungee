import {expect, test} from 'bun:test';
import {createHash} from 'node:crypto';
import {createIngress, validatePolicy, validatePublication, validateRouteAuthPolicy, DEFAULT_ROUTE_AUTH_POLICY, type AccessPublication, type CredentialExtractor} from '../../server/policy';
import {ANONYMOUS_PRINCIPAL} from '../../../../packages/core/src/plugin-extensions';
const token = `bng_data_${'A'.repeat(43)}`;
const target = {requestId: 'r', attemptId: 'a', principal: {domain: 'data', keyId: 'k', credentialVersion: 1}, routeId: 'route', serviceId: 'service', upstreamId: 'u', url: 'https://example.test', model: 'model', now: 10};
function publication(): AccessPublication { return {protectedRouteIds: ['route', 'other'], byKey: {k: {routes: ['route'], models: ['model']}}, credentials: [{id: 'k', domain: 'data', name: 'key', prefix: 'bng_data_A', digest: createHash('sha256').update(token).digest('hex'), createdAt: 1, expiresAt: null, revokedAt: null, credentialVersion: 1}]}; }
test('only explicit protected routes authenticate; same service routes remain independent', () => {
  const plugin = createIngress(), value = publication();
  const auth = plugin.authenticate!(new Request('https://example.test', {headers: {authorization: `Bearer ${token}`}}), value as any, 10)!;
  expect(auth.principal).toEqual(target.principal);
  expect(plugin.resolveIdentity!({...target, authentication: auth.authentication}, value as any)).toEqual(target.principal);
  expect(plugin.resolveIdentity!({...target, routeId: 'public'}, value as any)).toEqual(ANONYMOUS_PRINCIPAL);
  expect(plugin.plan({...target, principal: ANONYMOUS_PRINCIPAL, routeId: 'public'}, value as any, null)).toEqual({snapshot: null});
  expect(() => plugin.resolveIdentity!(target, value as any)).toThrow('unauthorized');
  const plan = plugin.plan(target, value as any, null);
  expect(plan.denial).toBeUndefined();
  for (const patch of [{model: 'model-2026'}, {routeId: 'other'}]) expect(plugin.beforeAttempt!({...target, ...patch}, plan.snapshot!)).toMatchObject({status: 403});
  expect(plugin.plan({...target, routeId: 'other'}, value as any, null).denial).toMatchObject({status: 403});
  expect(plugin.plan({...target, serviceId: null}, value as any, null).denial).toBeUndefined();
});
test('revoking the last credential preserves route protection and existing pinned grants', () => {
  const plugin = createIngress(), value = publication(), plan = plugin.plan(target, value as any, null);
  const auth = plugin.authenticate!(new Request('https://example.test', {headers: {authorization: `Bearer ${token}`}}), value as any, 10)!;
  value.credentials[0]!.revokedAt = 5; value.credentials[0]!.credentialVersion = 2;
  expect(() => plugin.resolveIdentity!({...target, authentication: auth.authentication}, value as any)).toThrow('unauthorized');
  expect(value.protectedRouteIds).toEqual(['route', 'other']);
  expect(plugin.beforeAttempt!(target, plan.snapshot!)).toBeNull();
});
test('scope null is unrestricted, empty array denies all, service and unknown fields are rejected', () => {
  expect(validatePolicy({routes: null, models: null})).toEqual({routes: null, models: null});
  expect(validatePolicy({routes: [], models: []})).toEqual({routes: [], models: []});
  expect(() => validatePolicy({services: ['service'], routes: null, models: null})).toThrow();
  expect(() => validatePolicy({routes: null})).toThrow();
});

test('model wildcards apply both at admission and to final attempts, with literal punctuation', () => {
  const plugin = createIngress();
  const cases: [string, string, boolean][] = [
    ['gpt-*', 'gpt-4.1-mini', true], ['gpt-*', 'GPT-4.1', false],
    ['gpt-4.1', 'gpt-4.1-mini', false], ['*mini', 'gpt-4.1-mini', true],
    ['gpt-*-mini', 'gpt-4.1-mini', true], ['gpt-*-mini', 'gpt-mini', false],
    ['gpt-**', 'gpt-', true], ['*a', 'aaa', true], ['ab*bc', 'abc', false],
    ['gpt-4.*', 'gpt-4x1', false], ['model[1]?', 'model[1]?', true],
    ['model[1]?', 'model1x', false], ['*', 'any-model', true],
  ];
  for (const [pattern, model, allowed] of cases) {
    const value = publication(); value.byKey.k = {routes: ['route'], models: [pattern]};
    expect(plugin.plan({...target, model}, value as any, null).denial === undefined).toBe(allowed);
    expect(plugin.beforeAttempt!({...target, model}, {routeId: 'route', policy: value.byKey.k} as any) === null).toBe(allowed);
  }
  const value = publication(); value.byKey.k = {routes: ['route'], models: ['gpt-*', 'gemini-*']};
  const plan = plugin.plan({...target, model: 'gpt-4.1'}, value as any, null);
  expect(plugin.beforeAttempt!({...target, model:'gemini-pro'}, plan.snapshot!)).toBeNull();
  expect(plugin.beforeAttempt!({...target, model:'other'}, plan.snapshot!)).toMatchObject({status:403});
  value.byKey.k.models = ['*'];
  expect(plugin.plan({...target, model:null}, value as any, null).denial).toMatchObject({status:403});
  value.byKey.k.models = [];
  expect(plugin.plan(target, value as any, null).denial).toMatchObject({status:403});
});

const gemini = {kind: 'header', name: 'x-goog-api-key', format: 'raw'} as const;
const query = {kind: 'query', name: 'key'} as const;
const custom = {kind: 'header', name: 'x-private-key', format: 'prefix', prefix: 'Key='} as const;
const bearer = DEFAULT_ROUTE_AUTH_POLICY.extractors[0]!;
const authPolicy = (extractors: readonly CredentialExtractor[], stripMatched = true) => ({extractors, stripMatched});
const request = (headers: HeadersInit = {}, search = '') => new Request(`https://example.test/${search}`, {headers});
function source(request: Request, value: AccessPublication) {
  const evidence = createIngress().authenticate!(request, value as any, 10)?.authentication;
  return {...target, principal: ANONYMOUS_PRINCIPAL, authentication: evidence};
}

test('configured literal carriers resolve the same Key and strip only the selected source', () => {
  const plugin = createIngress();
  const cases: [CredentialExtractor, Request][] = [
    [bearer, request({authorization: `bEaReR   ${token}`})],
    [gemini, request({'X-Goog-Api-Key': token, authorization: 'Bearer upstream-secret'})],
    [{kind: 'header', name: 'x-api-key', format: 'raw'}, request({'x-api-key': token})],
    [{kind: 'header', name: 'api-key', format: 'raw'}, request({'api-key': token})],
    [custom, request({'x-private-key': `Key=${token}`})],
    [{kind: 'header', name: 'authorization', format: 'scheme', scheme: 'ApiKey'}, request({authorization: `ApiKey ${token}`})],
    [query, request({}, `?key=${token}&alt=sse`)],
    [{kind: 'query', name: '私钥'}, request({}, `?${encodeURIComponent('私钥')}=${token}`)],
  ];
  for (const [ext, req] of cases) {
    const value = publication(); value.routeAuth = {route: authPolicy([ext])};
    const inbound = source(req, value);
    expect(plugin.resolveIdentity!(inbound, value as any)).toEqual(target.principal);
    expect(plugin.resolveStripCarriers!(inbound, value as any)).toEqual([{kind: ext.kind, name: ext.name}]);
    value.routeAuth.route = authPolicy([ext], false);
    expect(plugin.resolveStripCarriers!(inbound, value as any)).toEqual([]);
  }
});

test('first protected route selects the carrier without changing Key route scope', () => {
  const plugin = createIngress(), value = publication();
  value.routeAuth = {route: authPolicy([gemini]), other: authPolicy([custom])};
  const inbound = source(request({'x-goog-api-key': token, 'x-private-key': `Key=${token}`}), value);
  expect(plugin.resolveStripCarriers!({...inbound, entryRouteId: 'route', routeId: 'other'}, value as any)).toEqual([{kind: 'header', name: gemini.name}]);
  expect(plugin.resolveStripCarriers!({...inbound, entryRouteId: 'public', routeId: 'other'}, value as any)).toEqual([{kind: 'header', name: custom.name}]);
  expect(plugin.plan({...inbound, principal: target.principal, entryRouteId: 'route', routeId: 'other'}, value as any, null).denial?.status).toBe(403);
  expect(plugin.resolveIdentity!({...inbound, routeId: 'public'}, value as any)).toEqual(ANONYMOUS_PRINCIPAL);
  expect(plugin.resolveStripCarriers!({...inbound, routeId: 'public'}, value as any)).toEqual([]);
  const wrongCarrier = source(request({authorization: `Bearer ${token}`}), value);
  expect(() => plugin.resolveIdentity!(wrongCarrier, value as any)).toThrow('unauthorized');
  value.routeAuth.route = authPolicy([gemini, query]);
  expect(() => plugin.resolveIdentity!(inbound, value as any)).toThrow('admission_policy_changed');
});

test('explicit route delegation keeps entry identity and strips only recognized credentials', () => {
  const plugin = createIngress(), value = publication();
  value.routeDispatchAllowlist = {other: ['public', 'route']};
  const policy = value as any;
  const internalDispatch = {plugin: 'router', targetType: 'route' as const};
  for (const [header, strip] of [[`Bearer ${token}`, true], [`Bearer bng_data_${'X'.repeat(43)}`, true], ['Bearer oauth-token', false]] as const) {
    const call = {...source(request({authorization: header}), value), routeId:'other', entryRouteId:'public', internalDispatch};
    expect(plugin.resolveIdentity!(call, policy)).toEqual(ANONYMOUS_PRINCIPAL);
    expect(plugin.resolveStripCarriers!(call, policy)).toEqual(strip ? [{kind:'header', name:'authorization'}] : []);
    expect(plugin.allowsInternalAnonymous!(call, policy)).toBe(true);
    expect(plugin.plan(call, policy, null)).toEqual({snapshot:null});
  }
  const call = {...source(request({authorization:`Bearer ${token}`}), value), routeId:'other', entryRouteId:'route', internalDispatch};
  expect(plugin.resolveIdentity!(call, policy)).toEqual(target.principal);
  expect(plugin.resolveStripCarriers!(call, policy)).toEqual([{kind:'header', name:'authorization'}]);
  expect(plugin.plan({...call, principal:target.principal}, policy, null).snapshot).toMatchObject({scopes:['route']});
  expect(plugin.authorize!({...call, principal:target.principal, internalDispatch:undefined}, policy)).toMatchObject({status:403});
});

test('multiple agreeing carriers select one principal; conflicting and ambiguous credentials are denied', () => {
  const plugin = createIngress(), value = publication();
  value.defaultAuth = authPolicy([gemini, query]);
  const second = `bng_data_${'B'.repeat(43)}`;
  const another = {...value.credentials[0]!, id: 'another', digest: createHash('sha256').update(second).digest('hex')};
  value.credentials.push(another);
  expect(plugin.resolveStripCarriers!(source(request({'x-goog-api-key': token}, `?key=${token}`), value), value as any)).toEqual([
    {kind: 'header', name: gemini.name}, {kind: 'query', name: query.name},
  ]);
  for (const expiresAt of [null, 10]) {
    another.expiresAt = expiresAt;
    expect(() => plugin.resolveIdentity!(source(request({'x-goog-api-key': token}, `?key=${second}`), value), value as any)).toThrow('unauthorized');
  }
  expect(() => plugin.resolveIdentity!(source(request({'x-goog-api-key': token}, `?key=${token}&key=${token}`), value), value as any)).toThrow('unauthorized');
  const repeated = new Headers(); repeated.append(gemini.name, token); repeated.append(gemini.name, token);
  expect(() => plugin.resolveIdentity!(source(request(repeated, `?key=${token}`), value), value as any)).toThrow('unauthorized');
});

test('extractor configuration and per-request evidence enforce bounds', () => {
  const plugin = createIngress(), value = publication();
  for (const name of ['host', 'Cookie', 'x-bungee-internal-test', 'x-forwarded-for', 'sec-fetch-site', 'bad field']) {
    expect(() => validateRouteAuthPolicy({stripMatched: true, extractors: [{kind: 'header', name, format: 'raw'}]})).toThrow('invalid_auth_policy');
  }
  expect(() => validateRouteAuthPolicy(authPolicy([gemini, {...gemini, name: 'X-Goog-Api-Key'}]))).toThrow('invalid_auth_policy');
  const group = (n: number): CredentialExtractor[] => Array.from({length: 8}, (_, i) => ({kind: 'header', name: `x-key-${n}-${i}`, format: 'raw'}));
  value.defaultAuth = authPolicy(group(0));
  value.routeAuth = {other: authPolicy(group(1)), a: authPolicy(group(2)), b: authPolicy(group(3))};
  expect(validatePublication(value)).toBeDefined();
  expect(() => validatePublication({...value, routeAuth: {...value.routeAuth, c: authPolicy([query])}})).toThrow('invalid_auth_policy');
  const inbound = source(request(Object.fromEntries([...group(0), group(1)[0]!].map(ext => [ext.name, token]))), value);
  expect(inbound.authentication).toMatchObject({overflow: true, matches: []});
  expect(() => plugin.resolveIdentity!(inbound, value as any)).toThrow('unauthorized');
  expect(plugin.resolveIdentity!({...inbound, routeId: 'public'}, value as any)).toEqual(ANONYMOUS_PRINCIPAL);
});
