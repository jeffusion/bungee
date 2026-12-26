import { describe, expect, test } from 'bun:test';
import {
  assertCredentialTarget,
  applyOutboundHeaderProfile,
  credentialPolicyFromProvider,
  providerProfileOrigin,
  stripCredentialHeaders,
  validateCredentialLease,
  sanitizeError,
} from '../../src/worker/request/credential';
import { DataAdmissionError } from '../../src/data-admission/errors';

const policy = {
  allowedOrigins: ['https://api.example.test'],
  allowedRequests: [{ pathname: '/v1/chat', methods: ['POST'] }],
  allowedHeaderNames: ['authorization', 'x-api-key'],
};

const manifest = {
  contributes: {
    endpointProviders: [{
      id: 'provider',
      profiles: { default: { origin: 'https://api.example.test', credentialPolicy: policy } },
    }],
  },
};

const profileManifest = {
  contributes: {
    endpointProviders: [{
      id: 'provider',
      profiles: {
        default: {
          origin: 'https://api.example.test',
          credentialPolicy: {
            allowedOrigins: ['https://api.example.test'],
            allowedRequests: [
              {
                pathname: '/v1/chat', methods: ['POST'],
                outboundHeaders: {
                  passthrough: ['User-Agent', 'Originator'],
                  set: { Accept: 'application/json' },
                },
              },
              { pathname: '/v1/chat', methods: ['GET'], outboundHeaders: { passthrough: [], set: {} } },
            ],
            allowedHeaderNames: ['authorization', 'x-api-key'],
          },
        },
      },
    }],
  },
};

describe('request credential boundary', () => {
  test('redaction preserves the validated cross-bundle admission contract without copying arbitrary error fields', () => {
    const foreign = Object.assign(new Error('private outer message'), {
      name: 'DataAdmissionError', status: 502, code: 'llm_adapter_unsupported_content', retryAfter: 3,
      details: { message: 'Bad provider response PRIVATE_TOKEN', param: 'choices[0].message' }, secret: 'PRIVATE_TOKEN',
    });
    const safe = sanitizeError(foreign, ['PRIVATE_TOKEN']);
    expect(safe).toBeInstanceOf(DataAdmissionError);
    expect(safe).toMatchObject({ status: 502, code: foreign.code, retryAfter: 3,
      details: { message: 'Bad provider response [REDACTED]', param: 'choices[0].message' } });
    expect(JSON.stringify(safe)).not.toContain('PRIVATE_TOKEN');
    expect(safe.message).toBe(foreign.code);
    expect('secret' in safe).toBe(false);
    expect(foreign.details.message).toContain('PRIVATE_TOKEN');
    expect(sanitizeError(Object.assign(new Error('PRIVATE_TOKEN'), { name: 'DataAdmissionError', status: 200, code: 'invalid' }), ['PRIVATE_TOKEN']))
      .not.toBeInstanceOf(DataAdmissionError);
    expect(sanitizeError(Object.assign(new Error(), { name: 'DataAdmissionError', status: 502, code: 'PRIVATE_TOKEN' }), ['PRIVATE_TOKEN']))
      .toMatchObject({ code: 'data_admission_rejected', message: 'data_admission_rejected' });
  });
  test('requires the verified contribution policy and never falls back', () => {
    expect(credentialPolicyFromProvider(manifest, 'provider', 'default').allowedHeaderNames).toEqual(['authorization', 'x-api-key']);
    expect(providerProfileOrigin(manifest, 'provider', 'default')).toBe('https://api.example.test');
    expect(() => credentialPolicyFromProvider({}, 'provider', 'default')).toThrow();
    expect(() => credentialPolicyFromProvider({ contributes: { endpointProviders: [{ id: 'provider' }] } }, 'provider', 'default')).toThrow();
    // A profile that is not declared never falls back to another profile's policy.
    expect(() => credentialPolicyFromProvider(manifest, 'provider', 'other')).toThrow();
  });

  test('scrubs client credentials and rejects a changed target', () => {
    const policy = credentialPolicyFromProvider(manifest, 'provider', 'default');
    const headers = new Headers({
      authorization: 'TEST_SECRET',
      cookie: 'session=TEST_SECRET',
      'x-api-key': 'client-secret',
      'x-goog-api-key': 'client-secret',
      'x-custom-auth': 'client-secret',
      'x-request-id': 'safe',
    });
    stripCredentialHeaders(headers, policy, ['X-Custom-Auth']);
    expect(headers.get('authorization')).toBeNull();
    expect(headers.get('cookie')).toBeNull();
    expect(headers.get('x-api-key')).toBeNull();
    expect(headers.get('x-goog-api-key')).toBeNull();
    expect(headers.get('x-custom-auth')).toBeNull();
    expect(headers.get('x-request-id')).toBe('safe');
    expect(() => assertCredentialTarget(
      new URL('https://api.example.test/v1/other'),
      new URL('https://api.example.test/v1/chat'),
      policy,
      'POST',
      '/v1/chat',
    )).toThrow();
  });

  test('selects the outbound profile by pathname and method and builds a closed header set', () => {
    const policy = credentialPolicyFromProvider(profileManifest, 'provider', 'default');
    const postRule = assertCredentialTarget(
      new URL('https://api.example.test/v1/chat'),
      new URL('https://api.example.test'),
      policy,
      'POST',
    );
    expect(postRule.outboundHeaders).toEqual({
      passthrough: ['User-Agent', 'Originator'], set: { Accept: 'application/json' },
    });
    const source = new Headers({
      'user-agent': '  client-agent  ', originator: '   ', accept: 'client-accept',
      authorization: 'client-secret', 'x-api-key': 'client-key', 'x-safe': 'drop',
    });
    const outbound = applyOutboundHeaderProfile(source, postRule.outboundHeaders!);
    expect(outbound.get('user-agent')).toBe('client-agent');
    expect(outbound.get('originator')).toBeNull();
    expect(outbound.get('accept')).toBe('application/json');
    expect(outbound.get('authorization')).toBeNull();
    expect(outbound.get('x-api-key')).toBeNull();
    expect(outbound.get('x-safe')).toBeNull();

    const getRule = assertCredentialTarget(
      new URL('https://api.example.test/v1/chat'),
      new URL('https://api.example.test'),
      policy,
      'GET',
    );
    expect(getRule.outboundHeaders).toEqual({ passthrough: [], set: {} });
    expect(() => assertCredentialTarget(
      new URL('https://api.example.test/v1/other'),
      new URL('https://api.example.test'),
      policy,
      'POST',
    )).toThrow();
    expect(() => assertCredentialTarget(
      new URL('https://api.example.test/v1/chat'),
      new URL('https://api.example.test'),
      policy,
      'PUT',
    )).toThrow();
  });

  test('runtime policy validation rejects duplicate rules and unsafe outbound profiles', () => {
    const duplicate = structuredClone(profileManifest) as any;
    duplicate.contributes.endpointProviders[0].profiles.default.credentialPolicy.allowedRequests.push({
      pathname: '/v1/chat', methods: ['post'],
    });
    expect(() => credentialPolicyFromProvider(duplicate, 'provider', 'default')).toThrow();

    for (const profile of [
      { passthrough: ['Host'], set: {} },
      { passthrough: ['Accept-Encoding'], set: {} },
      { passthrough: ['Keep-Alive'], set: {} },
      { passthrough: ['Proxy-Authenticate'], set: {} },
      { passthrough: ['TE'], set: {} },
      { passthrough: ['Trailer'], set: {} },
      { passthrough: ['X-Forwarded-For'], set: {} },
      { passthrough: ['User-Agent'], set: { 'user-agent': 'conflict' } },
      { passthrough: [], set: { Accept: 'bad\r\nvalue' } },
      { passthrough: [], set: { Accept: 'x'.repeat(8193) } },
    ]) {
      const invalid = structuredClone(manifest) as any;
      invalid.contributes.endpointProviders[0].profiles.default.credentialPolicy.allowedRequests[0].outboundHeaders = profile;
      expect(() => credentialPolicyFromProvider(invalid, 'provider', 'default')).toThrow();
    }
  });

  test('runtime credential validation keeps legal auth headers and rejects unsafe lease headers', () => {
    const legal = structuredClone(manifest) as any;
    legal.contributes.endpointProviders[0].profiles.default.credentialPolicy.allowedHeaderNames = [
      'Authorization', 'Chatgpt-Account-Id',
    ];
    expect(credentialPolicyFromProvider(legal, 'provider', 'default').allowedHeaderNames)
      .toEqual(['Authorization', 'Chatgpt-Account-Id']);
    for (const name of [
      'Host', 'Content-Length', 'Accept-Encoding', 'Keep-Alive', 'Proxy-Authenticate',
      'Proxy-Authorization', 'TE', 'Trailer', 'Transfer-Encoding', 'Upgrade',
      'Cookie', 'Set-Cookie', 'X-Forwarded-For', 'Sec-Fetch-Site',
    ]) {
      expect(() => credentialPolicyFromProvider({
        contributes: { endpointProviders: [{
          id: 'provider',
          profiles: { default: {
            origin: 'https://api.example.test',
            credentialPolicy: {
              ...policy,
              allowedHeaderNames: [name],
            },
          } },
        }] },
      }, 'provider', 'default')).toThrow();
      expect(() => validateCredentialLease({
        version: 1,
        expiresAt: Date.now() + 10_000,
        headers: { [name]: 'secret' },
      })).toThrow(/credential header/);
    }
  });

  test('rejects an expired lease', () => {
    expect(() => validateCredentialLease({
      version: 1,
      expiresAt: 10,
      headers: { 'x-provider-key': 'TEST_SECRET' },
    }, 11)).toThrow(/expired/);
  });
});
