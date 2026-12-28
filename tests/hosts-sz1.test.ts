import assert from 'node:assert/strict';
import test from 'node:test';
import { withProvider } from './helpers.js';

// Synthetic examples using the SignDomains HTTP KB operations and SW Hosting
// OpenAPI 0.2.13 examples in docs/providers/hosts-sz1.json. No account data.
test('SignDomains keeps its own rates and credentials across LogicBoxes search operations', async () => {
  const seen: URL[] = [];
  await withProvider('signdomains', req => {
    const url = new URL(req.url);
    seen.push(url);
    switch (url.pathname) {
      case '/api/domains/available.json':
        return Response.json({
          'samplebox.com': { status: 'regthroughothers' },
          'sample.com': { status: 'available', costHash: { create: '58', renew: '65', sellingCurrencySymbol: 'INR' } },
        });
      case '/api/domains/v5/suggest-names.json': return Response.json({ 'samplebox.com': 'available' });
      case '/api/products/reseller-cost-price.json': return Response.json({ domcno: { addnewdomain: { 1: '19' } } });
      case '/api/domains/premium/available.json': return Response.json({ 'sampleclub.com': '500' });
      default: return new Response(null, { status: 400 });
    }
  }, async call => {
    const args = { query: 'sample', tlds: ['com'] };
    const { results } = await call('discover_domain_options', {
      ...args, includeUnavailable: true, maxResults: 2, maxBaseNames: 1,
    });
    const rated = results.find((item: any) => item.domain === 'sample.com');
    const suggestion = results.find((item: any) => item.domain === 'samplebox.com');
    assert.equal(rated.status, 'premium');
    assert.equal(rated.quotes[0].registrar, 'signdomains');
    assert.equal(rated.quotes[0].upstream, 'logicboxes');
    assert.equal(rated.quotes[0].reportedAmount, 58);
    assert.equal(rated.quotes[0].currency, 'INR');
    assert.equal(rated.cheapestQuote, null);
    assert.deepEqual(suggestion.suggestedBy, ['signdomains']);
    assert.equal(suggestion.status, 'registered');
    assert.equal(suggestion.quotes[0].exact, false);
    assert.equal(suggestion.quotes[0].registrationCost, 19);
    const { listings: [sale] } = await call('search_domain_listings', args);
    assert.deepEqual([sale.provider, sale.domain, sale.price], ['signdomains', 'sampleclub.com', 500]);
  }, { SIGNDOMAINS_USER_ID: 'partner', SIGNDOMAINS_API_KEY: 'fixture', RESELLERCLUB_API_KEY: 'other' });
  assert.ok(seen.every(u => u.searchParams.get('api-key') === 'fixture' && u.searchParams.get('auth-userid') === 'partner'));
  assert.deepEqual(seen[1].searchParams.getAll('domain-name').sort(), ['sample', 'samplebox']);
  assert.equal(seen[1].origin, 'https://domaincheck.httpapi.com');
  assert.equal(seen.at(-1)?.searchParams.get('key-word'), 'sample');
});

test('SW Hosting checks one label across extensions and keeps price periods unknown', async () => {
  const seen: Request[] = [];
  await withProvider('swhosting', req => {
    seen.push(req);
    const path = new URL(req.url).pathname;
    if (path === '/v1/domains/available') return Response.json({
      domains: [{ domain: 'Sample.NET.', available: false }, { domain: 'sample.com', available: true }],
      errors: [{ domain: 'sample.es' }],
    });
    if (path === '/v1/domains/second.com/available') return Response.json({ domain: 'second.com', available: true });
    if (path.endsWith('/prices/com')) return Response.json({ com: {
      currency: 'EUR', register_price: 13.43, renew_price: 14.59, transfer_price: 14,
      promotion: 'Y', promo_register_price: 11.25,
    } });
    return Response.json({});
  }, async call => {
    const domains = ['sample.com', 'sample.net', 'sample.es', 'second.com'];
    const { ranking } = await call('assess_domain_candidates', { query: 'sample', domains });
    const rows = domains.map(domain => ranking.find((row: any) => row.domain === domain));
    const signals = rows.map(row => row.availabilitySignals[0]);
    assert.deepEqual(signals.map(s => s.status), ['available', 'unavailable', 'failed', 'available']);
    assert.ok(signals.every(s => s.source === 'swhosting' && s.evidence === 'registrar'));
    assert.equal(rows[0].availability, null);
    assert.equal(rows[0].cheapestQuote, null);
    const [price] = rows[0].quotes;
    assert.deepEqual([price.registrar, price.exact, price.currency, price.reportedAmount, price.renewalTermCost],
      ['swhosting', false, 'EUR', 13.43, 14.59]);
    assert.equal(price.registrationCost, undefined);
    assert.match(price.promotion, /11\.25/);
  });
  assert.equal(seen[0].url, 'https://api.swhosting.com/v1/domains/available?name=sample&tlds=com&tlds=net&tlds=es');
  assert.equal(seen[1].url, 'https://api.swhosting.com/v1/domains/second.com/available');
  assert.ok(seen.every(r => r.method === 'GET' && r.headers.get('authorization') === 'Bearer fixture'));
});

test('SW Hosting flags omissions, rejects mistyped flags and suppresses raw errors', async () => {
  await withProvider('swhosting', req => req.url.includes('available?') ? Response.json({
    domains: [{ domain: 'sample.net', available: 'true' }, { domain: 'other.com', available: true }],
    message: 'private-response',
  }) : Response.json({}), async call => {
    const data = await call('assess_domain_candidates', { query: 'sample', domains: ['sample.com', 'sample.net'] });
    assert.ok(data.ranking.every((r: any) => r.status === 'failed'));
    assert.equal(data.coverage.partial, true);
    assert.doesNotMatch(JSON.stringify(data), /private-response/);
  });
});
