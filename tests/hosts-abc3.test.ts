import assert from 'node:assert/strict';
import test from 'node:test';
import { withProvider } from './helpers.js';

// Synthetic shape from Cosmotown Reseller API V1.2, Search Domains.
// https://documenter.getpostman.com/view/21007590/2sAYkLnxYY#07f5fe79-ff84-43bf-bf8d-d2b85af5ce12
test('Cosmotown matches its native batch by name, omits failed prices and preserves an unrankable amount', async () => {
  const names = ['sproutkit.com', 'sproutlab.net', 'sproutapp.com', 'sproutgo.com'];
  const requests: Request[] = [];
  await withProvider('cosmotown', req => {
    requests.push(req);
    return Response.json({ domains: requests.length === 1 ? [
      { domain: 'SPROUTLAB.NET.', status: 'not_available', price: 7.95 },
      { domain: 'sproutkit.com', status: 'available', price: 9.25, sld: 'sproutkit', tld: 'com' },
      { domain: 'unrequested.net', status: 'available', price: 8 },
    ] : [{ domain: 'sproutgo.com', status: false, price: '0', message: 'private failure detail' }] });
  }, async call => {
    const value = await call('assess_domain_candidates', { domains: names, query: 'sprout' });
    const rows = names.map(domain => value.ranking.find((row: any) => row.domain === domain));
    assert.deepEqual(rows.map(row => row.availabilitySignals[0].status), ['available', 'unavailable', 'failed', 'failed']);
    assert.deepEqual(rows.map(row => row.availability), [null, false, null, null]);
    assert.equal(rows[0].availabilitySignals[0].source, 'cosmotown');
    assert.equal(rows[0].availabilitySignals[0].evidence, 'registrar');
    assert.match(rows[2].availabilitySignals[0].note, /omitted/);
    assert.deepEqual(rows.map(row => row.quotes.length), [1, 0, 0, 0]);
    const price = rows[0].quotes[0];
    assert.equal(price.registrar, 'cosmotown');
    assert.equal(price.reportedAmount, 9.25);
    assert.equal(price.registrationCost, undefined);
    assert.equal(price.minimumRegistrationYears, undefined);
    assert.equal(price.currency, 'UNKNOWN');
    assert.equal(rows[0].cheapestQuote, null);
    assert.equal(value.coverage.partial, true);
    assert.doesNotMatch(JSON.stringify(value), /private failure detail/);
  });
  assert.equal(requests.length, 2);
  for (const req of requests) {
    assert.equal(req.url, 'https://cosmotown.com/v1/reseller/searchdomains');
    assert.equal(req.method, 'POST');
    assert.equal(req.headers.get('X-API-TOKEN'), 'fixture');
    assert.equal(req.headers.get('Content-Type'), 'application/json');
    assert.equal(req.headers.get('Accept'), 'application/json');
  }
  assert.deepEqual(await requests[0].json(), { domains: names.slice(0, 3) });
  assert.deepEqual(await requests[1].json(), { domains: names.slice(3) });
});

test('Cosmotown rejects malformed envelopes and cannot invent a price', async () => {
  let requests = 0;
  await withProvider('cosmotown', () => Response.json(++requests === 1 ? { domains: null } :
    { domains: [{ domain: 'sproutkit.com', status: 'available', price: 'n/a' }] }), async call => {
    const compare = () => call('compare_domain_prices', { domain: 'sproutkit.com' });
    assert.equal((await compare()).comparison.status, 'failed');
    const { comparison } = await compare();
    assert.equal(comparison.availabilitySignals[0].status, 'available');
    assert.deepEqual(comparison.quotes, []);
  });
});

test('Cosmotown sends no requests without a key, provider enablement and metered consent', async () => {
  let requests = 0;
  for (const env of [{ COSMOTOWN_API_KEY: '' }, { DOMAIN_PROVIDERS: '' }, { DOMAIN_METERED_PROVIDERS: '' }]) {
    await withProvider('cosmotown', () => {
      requests++;
      return Response.json({});
    }, async call => {
      const response = await call('compare_domain_prices', { domain: 'sproutkit.com' });
      assert.equal(response.coverage.partial, true);
      assert.deepEqual(response.coverage.used, []);
    }, env);
  }
  assert.equal(requests, 0);
});
