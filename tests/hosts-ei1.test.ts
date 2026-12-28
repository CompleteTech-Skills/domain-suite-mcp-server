import assert from 'node:assert/strict';
import test from 'node:test';
import { withProvider } from './helpers.js';

// Synthetic examples following the DomainAvailableResponse and
// DomainAvailableBulkMixed models at https://developer.brandsight.com/.
const sample = { domain: 'sample.dev', available: true, definitive: true, currency: 'EUR',
  period: 1, price: 12_340_000, registryPremiumPricing: true };

test('Brandsight requests an accurate registration check using corporate credentials and preserves units', async () => {
  const requests: Request[] = [];
  await withProvider('brandsight', req => {
    requests.push(req);
    return Response.json(sample);
  }, async call => {
    const { comparison } = await call('compare_domain_prices', { domain: 'SAMPLE.dev.' });
    assert.equal(comparison.consensusAvailable, true);
    assert.equal(comparison.status, 'premium');
    const [signal] = comparison.availabilitySignals;
    assert.deepEqual([signal.source, signal.upstream, signal.evidence], ['brandsight', 'godaddy', 'registry']);
    const [q] = comparison.quotes;
    assert.deepEqual([q.registrar, q.exact, q.currency, q.totalInitialCost, q.registrationCost, q.feesIncluded],
      ['brandsight', true, 'EUR', 12.34, 12.34, false]);
    assert.equal(comparison.cheapestQuote, null);
    assert.deepEqual(comparison.livePurchasableVia, []);
  }, { BRANDSIGHT_API_KEY: 'test-key', BRANDSIGHT_API_SECRET: 'test-secret', GODADDY_PAT: 'unused' });
  assert.equal(requests.length, 1);
  const [req] = requests;
  assert.equal(req.method, 'GET');
  assert.equal(req.url, 'https://api.godaddy.com/v2/domains/available?domain=sample.dev&period=1&type=REGISTRATION&optimizeFor=ACCURACY');
  assert.equal(req.headers.get('Authorization'), 'sso-key test-key:test-secret');
});

test('Brandsight 203 joins reordered rows, keeps multi-year totals and redacts per-name errors', async () => {
  const requests: Request[] = [];
  const domains = ['sample.dev', 'sample.io', 'sample.net', 'sample.com', 'sample.ai', 'sample.org'];
  await withProvider('brandsight', req => {
    requests.push(req);
    return Response.json({
      domains: [
        { domain: 'sample.com', available: true, definitive: false },
        { ...sample, domain: 'SAMPLE.IO.', period: 2 },
        { ...sample, currency: undefined },
        { domain: 'sample.net', available: false, definitive: true, reason: 'OWNED' },
      ],
      errors: [{ domain: 'sample.ai', code: 'INVALID', status: 422, path: 'request', message: 'private-echo' }],
    }, { status: 203 });
  }, async call => {
    const value = await call('assess_domain_candidates', { domains, query: 'sample' });
    assert.equal(value.coverage.partial, true);
    assert.doesNotMatch(JSON.stringify(value), /private-echo/);
    const byName = (domain: string) => value.ranking.find((row: any) => row.domain === domain);
    assert.equal(byName('sample.dev').quotes.length, 0);
    const [quote] = byName('sample.io').quotes;
    assert.equal(quote.registrationCost, undefined);
    assert.equal(quote.totalInitialCost, 12.34);
    assert.equal(quote.minimumRegistrationYears, 2);
    assert.equal(byName('sample.net').status, 'registered');
    assert.equal(byName('sample.com').availability, null);
    assert.equal(byName('sample.ai').status, 'failed');
    assert.match(byName('sample.org').availabilitySignals[0].note, /omitted/);
  });
  assert.equal(requests.length, 1);
  const [req] = requests;
  assert.equal(req.method, 'POST');
  assert.equal(req.url, 'https://api.godaddy.com/v2/domains/available?optimizeFor=ACCURACY');
  assert.equal(req.headers.get('Content-Type'), 'application/json');
  assert.deepEqual(await req.json(), domains);
});

test('Brandsight cannot borrow a retail credential, or run without metered permission', async () => {
  for (const overrides of [{ BRANDSIGHT_API_KEY: '', GODADDY_PAT: 'unused' }, { DOMAIN_METERED_PROVIDERS: '' }]) {
    let calls = 0;
    await withProvider('brandsight', () => { calls++; return Response.json(sample); }, async call => {
      const value = await call('compare_domain_prices', { domain: sample.domain });
      assert.equal(value.coverage.partial, true);
      assert.equal(value.comparison.consensusAvailable, null);
    }, overrides);
    assert.equal(calls, 0);
  }
});
