import assert from 'node:assert/strict';
import test from 'node:test';
import { withProvider } from './helpers.js';

// Synthetic responses from per-country Reseller API quick starts and
// error guide in docs/providers/hosts-abc1.json. No customer or price data.
const accounts = [
  ['afriregister', 'afriregister.africa', 'AFRIREGISTER_API_KEY'],
  ['afriregister-bf', 'afriregister.bf', 'AFRIREGISTER_BF_API_KEY'],
  ['afriregister-tz', 'afriregister.co.tz', 'AFRIREGISTER_TZ_API_KEY'],
  ['afriregister-ug', 'afriregister.co.ug', 'AFRIREGISTER_UG_API_KEY'],
] as const;
const env = Object.fromEntries(accounts.map(([id, , key]) => [key, 'fixture-' + id]));

for (const [id, host] of accounts) {
  test(id + ' uses only its own account and returns unconfirmed registrar evidence', async () => {
    const requests: Request[] = [];
    await withProvider(id, req => {
      requests.push(req);
      return Response.json({ success: true, data: {
        available: true, premium: true, manual: false, reseller_pricing: {},
      } });
    }, async call => {
      const { comparison, coverage } = await call('compare_domain_prices', { domain: 'Branded.Co.Ug.' });
      assert.equal(coverage.partial, false);
      const [signal] = comparison.availabilitySignals;
      assert.equal(signal.source, id);
      assert.equal(signal.upstream, 'afriregister');
      assert.equal(signal.status, 'premium');
      assert.equal(signal.evidence, 'registrar');
      assert.equal(comparison.consensusAvailable, null);
      assert.deepEqual(comparison.quotes, []);
    }, env);
    assert.equal(requests.length, 1);
    const [req] = requests;
    assert.equal(req.url, 'https://' + host + '/api/domains/check/');
    assert.equal(req.method, 'POST');
    assert.equal(req.headers.get('X-API-Key'), 'fixture-' + id);
    assert.equal(req.headers.get('Content-Type'), 'application/json');
    assert.deepEqual(await req.json(), { domain_name: 'branded', tld: 'co.ug' });
  });
}

test('Afriregister handles pending, manual, negative, malformed and contradictory data', async () => {
  const items = [
    [{ success: true, data: { available: true, manual: true } }, 'unknown'],
    [{ success: true, data: { pending: true } }, 'unknown'],
    [{ success: true, data: { available: false } }, 'unavailable'],
    [{ success: true, data: { available: true } }, 'available'],
    [{ success: true, data: { available: true, domain_name: 'another' } }, 'failed'],
    [{ success: true, data: { available: 'false' } }, 'failed'],
    [{ success: false, error: 'private-error' }, 'failed'],
    [{ success: true, error: 'private-error', data: { available: true } }, 'failed'],
  ] as const;
  let index = 0;
  await withProvider('afriregister', () => Response.json(items[index++][0]), async call => {
    for (const [, expected] of items) {
      const value = await call('compare_domain_prices', { domain: 'branded.africa' });
      assert.equal(value.comparison.availabilitySignals[0].status, expected);
      assert.equal(value.comparison.consensusAvailable, expected === 'unavailable' ? false : null);
      assert.doesNotMatch(JSON.stringify(value), /private-error/);
    }
  });
});

test('Afriregister requires an explicitly requested single domain and honors 429', async () => {
  let requests = 0;
  await withProvider('afriregister-ug', () => {
    requests++;
    return new Response(null, { status: 429, headers: { 'Retry-After': '60' } });
  }, async call => {
    await call('discover_domain_options', { query: 'branded', maxResults: 1 });
    assert.equal(requests, 0);
    for (const domain of ['first.africa', 'next.africa']) {
      const { coverage } = await call('compare_domain_prices', { domain });
      assert.equal(coverage.issues[0].httpStatus, 429);
      assert.ok(coverage.issues[0].retryAfter > 0);
    }
  });
  assert.equal(requests, 1);
});
