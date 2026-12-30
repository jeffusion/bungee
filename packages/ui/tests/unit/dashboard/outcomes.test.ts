import { expect, test } from 'bun:test';
import { groupUpstreams, rankFailures } from '../../../src/components/dashboard/outcomes';

const empty = { totalRequests: 0, successRequests: 0, failedRequests: 0, cancelledRequests: 0, pendingAttempts: 0,
  status2xx: 0, status3xx: 0, status4xx: 0, status5xx: 0, statusOther: 0 };

test('groups paths by effective host and port before ranking and calculating attempt rates', () => {
  const rows = groupUpstreams([
    { ...empty, upstream: 'http://example.org/', totalRequests: 4, failedRequests: 2, status4xx: 2 },
    { ...empty, upstream: 'https://EXAMPLE.org/a', totalRequests: 3, successRequests: 2, status2xx: 2, pendingAttempts: 1 },
    { ...empty, upstream: 'https://example.org:443/b', totalRequests: 3, failedRequests: 1, status5xx: 1, cancelledRequests: 1 },
  ]);
  expect(rows).toMatchObject([
    { upstream: 'example.org:443', totalRequests: 6, percentage: 60, successRate: 50, failureRate: 25, status2xx: 2, status5xx: 1 },
    { upstream: 'example.org:80', totalRequests: 4, percentage: 40, status4xx: 2 },
  ]);
  expect(rankFailures(rows).map(row => row.failedRequests)).toEqual([2, 1]);
});

test('keeps IPv6 ports distinct and reports null rates for excluded attempts only', () => {
  const rows = groupUpstreams([
    { ...empty, upstream: 'wss://[::1]:8443/ws', totalRequests: 1, pendingAttempts: 1 },
    { ...empty, upstream: 'https://[::1]:8443/api', totalRequests: 1, cancelledRequests: 1 },
    { ...empty, upstream: 'https://[::1]:9443/api', totalRequests: 1, successRequests: 1, status2xx: 1 },
  ]);
  expect(rows).toMatchObject([{ upstream: '[::1]:8443', successRate: null, failureRate: null }, { upstream: '[::1]:9443' }]);
});
