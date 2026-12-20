import { afterEach, expect, test } from 'bun:test';
import type { LogicalConfiguration } from '@jeffusion/bungee-types';
import {
  createProviderEndpoint,
  listEndpointProviders,
  listProviderEndpoints,
  loadProviderEndpointIndex,
  providerKey,
  providerListEndpoint,
  providerManageHref,
  providerResourceReferences,
  resolveProviderEndpoint,
  type EndpointProvider,
  type Plugin,
} from '../../../src/api/endpoint-providers';

function mockFetch(handler: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>): typeof fetch {
  return Object.assign(handler, { preconnect() {} });
}

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

const profiles = { codex: { origin: 'https://chatgpt.com' }, siwc: { origin: 'https://api.openai.com' } } as const;
function provider(overrides: Partial<EndpointProvider> = {}, plugin: Partial<Plugin> = {}): EndpointProvider {
  const name = plugin.name ?? 'chatgpt-oauth';
  return {
    plugin: { name, enabled: true, metadata: { contributes: {
      endpointProviders: [{ id: 'chatgpt-account', label: 'ui.providerLabel', listEndpoints: 'listProviderEndpoints', profiles }],
      api: [{ path: '/provider/endpoints', methods: ['GET'], handler: 'listProviderEndpoints', execution: 'control' }],
      navigation: [{ label: 'Accounts', path: '/accounts' }],
    } }, ...plugin },
    contribution: { id: 'chatgpt-account', label: 'ui.providerLabel', managePath: '/accounts',
      listEndpoints: 'listProviderEndpoints', profiles, ...overrides.contribution, ...(overrides.plugin ? { } : {}) } as EndpointProvider['contribution'],
    ...overrides,
  };
}

const item = (ref: string, label: string, profile: string, extra: Record<string, unknown> = {}) => ({ ref, label, profile, available: true, ...extra });

test('creates an endpoint pinned to the declared profile origin with a frozen provider reference', () => {
  const chatgpt = provider();
  const endpoint = createProviderEndpoint(chatgpt, item('acct-1', 'Team', 'siwc', { badge: 'SIWC' }), { weight: 50, priority: 2, position: 3 });
  expect(endpoint).toMatchObject({ target: 'https://api.openai.com', weight: 50, priority: 2, _position: 3,
    provider: { plugin: 'chatgpt-oauth', provider: 'chatgpt-account', profile: 'siwc', ref: 'acct-1' }, plugins: [] });
  expect(endpoint._uid).toMatch(/^[0-9a-f-]{36}$/);
  expect(Object.isFrozen(endpoint.provider)).toBe(true);
  expect(() => createProviderEndpoint(chatgpt, item('acct-1', 'Team', 'unknown'))).toThrow('endpoint provider profile origin is invalid');
  expect(() => createProviderEndpoint(provider({ contribution: { ...provider().contribution, profiles: { codex: { origin: 'https://chatgpt.com/path' } } } } as EndpointProvider),
    item('acct-1', 'Team', 'codex'))).toThrow('endpoint provider profile origin is invalid');
  expect(providerListEndpoint(chatgpt)).toEqual({ method: 'GET', path: '/provider/endpoints' });
  expect(providerManageHref(chatgpt)).toBe('#/plugins/chatgpt-oauth/accounts');
  expect(providerManageHref(provider({ contribution: { ...provider().contribution, managePath: 'accounts' } } as EndpointProvider))).toBeNull();
  // No exact control GET handler means the provider cannot be listed.
  expect(() => providerListEndpoint(provider({}, { metadata: { contributes: { endpointProviders: [{ id: 'chatgpt-account', label: 'x', listEndpoints: 'missing', profiles }] } } })))
    .toThrow('endpoint provider list declaration is unavailable');
});

test('counts direct and transitive references of a provider resource without mixing plugins or refs', () => {
  const ref = (id: string, service_id: string) => ({ id, position: 0, service_id, weight: 100, priority: 1, is_disabled: false });
  const managed = (refId: string, plugin = 'chatgpt-oauth') => ({ id: `e-${refId}-${plugin}`, position: 0, target: 'https://chatgpt.com', weight: 100, priority: 1, is_disabled: false,
    plugins: [], provider: { plugin, provider: 'chatgpt-account', profile: 'codex', ref: refId } });
  const service = (id: string, name: string, endpoints: ReturnType<typeof managed>[] = [], service_references: ReturnType<typeof ref>[] = []): LogicalConfiguration['services'][number] =>
    ({ id, position: 0, name, endpoints, plugins: [], ...(service_references.length ? { service_references } : {}) });
  const logical = {
    services: [
      service('s-pool', 'pool', [managed('acct-1'), managed('acct-2')]),
      service('s-parent', 'parent', [], [ref('r1', 's-pool')]),
      service('s-root', 'root', [], [ref('r2', 's-parent')]),
      service('s-other', 'other', [managed('acct-1', 'other-plugin')]),
      service('s-unrelated', 'unrelated', [managed('acct-9')]),
    ],
    routes: [
      { id: 'rt-direct', position: 0, path: '/direct', plugins: [], endpoints: [managed('acct-1')] },
      { id: 'rt-root', position: 1, path: '/root', plugins: [], service_references: [{ ...ref('r3', 's-root'), id: 'r3' }] },
      { id: 'rt-other', position: 2, path: '/other', plugins: [], service_references: [{ ...ref('r4', 's-unrelated'), id: 'r4' }] },
    ],
    plugins: [],
  } as unknown as LogicalConfiguration;
  expect(providerResourceReferences(logical, 'chatgpt-oauth', 'acct-1')).toEqual({
    services: [{ id: 's-pool', name: 'pool' }, { id: 's-parent', name: 'parent' }, { id: 's-root', name: 'root' }],
    routes: [{ id: 'rt-direct', path: '/direct' }, { id: 'rt-root', path: '/root' }],
    runtime: 'unknown',
  });
  expect(providerResourceReferences(logical, 'other-plugin', 'acct-1').services).toEqual([{ id: 's-other', name: 'other' }]);
  expect(providerResourceReferences(logical, 'chatgpt-oauth', 'acct-missing')).toEqual({ services: [], routes: [], runtime: 'unknown' });
});

test('lists provider resources through the declared control GET and drops malformed items', async () => {
  const chatgpt = provider();
  const calls: string[] = [];
  globalThis.fetch = mockFetch(async (input, init) => {
    calls.push(`${init?.method} ${String(input)}`);
    return Response.json({ items: [
      item('acct-1', 'Free', 'codex', { subtitle: 'free@example.test', badge: 'Codex', status: 'active' }),
      item('acct-2', 'API', 'siwc', { available: false, status: 'reauth_required', reason: 'token_expired' }),
      item('acct-3', 'Unknown profile', 'gpt-5'),
      item('', 'Empty ref', 'codex'),
      item('acct-5', 'Too long', 'codex', { ref: 'x'.repeat(129) }),
      { ref: 'acct-6', profile: 'codex', available: true },
      { ref: 'acct-7', label: 'No availability', profile: 'codex' },
      'junk',
    ], secret: 'never-copied' });
  });
  const resources = await listProviderEndpoints(chatgpt);
  expect(calls).toEqual(['GET /api/plugins/chatgpt-oauth/control/provider/endpoints']);
  expect(resources).toEqual([
    { ref: 'acct-1', label: 'Free', subtitle: 'free@example.test', badge: 'Codex', profile: 'codex', available: true, status: 'active' },
    { ref: 'acct-2', label: 'API', badge: undefined, profile: 'siwc', available: false, status: 'reauth_required', reason: 'token_expired' },
  ].map(entry => Object.fromEntries(Object.entries(entry).filter(([, value]) => value !== undefined))));
  expect(JSON.stringify(resources)).not.toContain('secret');

  globalThis.fetch = mockFetch(async () => Response.json({ items: 'not-an-array' }));
  await expect(listProviderEndpoints(chatgpt)).rejects.toThrow('endpoint provider response is invalid');
  await expect(listProviderEndpoints(provider({}, { enabled: false }))).rejects.toThrow('endpoint provider plugin is disabled');
});

test('one failing provider never blocks the index and resources resolve by plugin, provider and ref', async () => {
  const chatgpt = provider();
  const other = provider({ contribution: { id: 'other-pool', label: 'Other', listEndpoints: 'listProviderEndpoints', profiles: { default: { origin: 'https://other.example' } } } },
    { name: 'other-plugin', metadata: { contributes: {
      endpointProviders: [{ id: 'other-pool', label: 'Other', listEndpoints: 'listProviderEndpoints', profiles: { default: { origin: 'https://other.example' } } }],
      api: [{ path: '/pool', methods: ['GET'], handler: 'listProviderEndpoints', execution: 'control' }],
    } } });
  globalThis.fetch = mockFetch(async input => String(input).includes('other-plugin')
    ? new Response('unavailable', { status: 503 })
    : Response.json({ items: [item('acct-1', 'Free', 'codex')] }));
  const index = await loadProviderEndpointIndex([chatgpt, other, provider({}, { enabled: false })]);
  expect([...index.keys()]).toEqual([providerKey('chatgpt-oauth', 'chatgpt-account', 'acct-1')]);
  expect(resolveProviderEndpoint({ plugin: 'chatgpt-oauth', provider: 'chatgpt-account', profile: 'codex', ref: 'acct-1' }, index))
    .toMatchObject({ item: { label: 'Free' } });
  expect(resolveProviderEndpoint({ plugin: 'chatgpt-oauth', provider: 'chatgpt-account', profile: 'codex', ref: 'acct-2' }, index)).toBeUndefined();
  expect(resolveProviderEndpoint({ plugin: 'chatgpt-oauth', provider: 'other-pool', profile: 'default', ref: 'acct-1' }, index)).toBeUndefined();
  expect(resolveProviderEndpoint({ plugin: 'chatgpt-oauth', provider: 'chatgpt-account', profile: 'codex', ref: 'acct-1' })).toBeUndefined();

  // Only plugins declaring a complete provider contribution are discovered.
  globalThis.fetch = mockFetch(async () => Response.json([
    { name: 'chatgpt-oauth', enabled: true, metadata: { contributes: { endpointProviders: [{ id: 'chatgpt-account', label: 'ChatGPT', listEndpoints: 'listProviderEndpoints', profiles }] } } },
    { name: 'broken', enabled: true, metadata: { contributes: { endpointProviders: [{ id: 'broken' }] } } },
    { name: 'disabled', enabled: false, metadata: { contributes: { endpointProviders: [{ id: 'off', label: 'Off', listEndpoints: 'x', profiles }] } } },
  ]));
  expect((await listEndpointProviders()).map(({ plugin }) => plugin.name)).toEqual(['chatgpt-oauth', 'disabled']);
  expect((await listEndpointProviders({ enabledOnly: true })).map(({ plugin }) => plugin.name)).toEqual(['chatgpt-oauth']);
});
