import assert from 'node:assert/strict';
import test from 'node:test';
import { withProvider } from './helpers.js';

// Synthetic data follows the official response examples at
// https://xxapi.cn/doc/whois, /doc/realtimewhois and /doc/getDomainRegistrarList.
const record = (domain: string) => Response.json({
  code: 200, data: {
    'Domain Name': domain,
    data: { domain_name: domain, registration_time: '2020-01-01T12:00:00.0Z',
      expiration_time: '2099-01-01T12:00:00.0Z', registrant: 'fixture-contact' },
  },
});
const input = { domain: 'sample.com' };

test('XXAPI anonymous WHOIS is indexed and catalog amounts keep seller, currencies and unknown term', async () => {
  const requests: Request[] = [];
  await withProvider('xxapi', req => {
    requests.push(req);
    if (req.url.includes('whois?')) return record('SAMPLE.COM.');
    return Response.json({ code: 200, data: [
      { domain: '', registrar: 'zzy', currency: 'cny', new: 77, renew: 81, transfer: 62, updatedtime: '2026-12-01 00:00:00' },
      { domain: '.com', registrar: 'example', currency: 'EUR', new: '9.30' },
      { domain: 'net', registrar: 'other', currency: 'USD', new: 1 },
      { domain: 'com', registrar: 'missing', currency: 'USD' },
    ] });
  }, async call => {
    const { comparison, coverage } = await call('compare_domain_prices', input);
    assert.equal(comparison.consensusAvailable, null);
    assert.equal(comparison.availabilitySignals[0].source, 'xxapi');
    assert.equal(comparison.availabilitySignals[0].evidence, 'indexed');
    assert.equal(comparison.cheapestQuote, null);
    assert.equal(comparison.quotes.length, 2);
    const [a, b] = comparison.quotes;
    assert.deepEqual([a.seller, a.registrar, a.currency, a.reportedAmount, a.renewalTermCost, a.transferCost],
      ['zzy', 'xxapi', 'CNY', 77, 81, 62]);
    assert.equal(a.exact, false);
    assert.equal(a.registrationCost, undefined);
    assert.equal(b.currency, 'EUR');
    assert.equal(b.reportedAmount, 9.3);
    assert.equal(coverage.partial, true);
    assert.ok(!JSON.stringify(comparison).includes('fixture-contact'));
    assert.deepEqual(requests.map(r => r.url), [
      'https://v2.xxapi.cn/api/whois?domain=sample.com',
      'https://v2.xxapi.cn/api/getDomainRegistrarList?domain=com&order=new',
    ]);
    assert.ok(requests.every(r => r.method === 'GET' && !r.headers.has('Authorization')));
  }, { XXAPI_KEY: 'fixture' });
});

test('XXAPI uncached WHOIS uses only its own bearer token and rejects mismatched records', async () => {
  const requests: Request[] = [];
  await withProvider('xxapi-realtime', req => {
    requests.push(req);
    return record(requests.length === 1 ? input.domain : 'other.com');
  }, async call => {
    const { comparison } = await call('compare_domain_prices', input);
    assert.equal(comparison.consensusAvailable, false);
    assert.equal(comparison.availabilitySignals[0].status, 'registered');
    assert.equal(comparison.availabilitySignals[0].source, 'xxapi-realtime');
    assert.equal(comparison.availabilitySignals[0].upstream, 'xxapi');
    assert.equal(requests[0].url, 'https://v2.xxapi.cn/api/realtimewhois?domain=sample.com');
    assert.equal(requests[0].headers.get('authorization'), 'Bearer fixture');
    const invalid = await call('compare_domain_prices', input);
    assert.equal(invalid.comparison.status, 'failed');
    assert.equal(invalid.comparison.consensusAvailable, null);
    assert.doesNotMatch(JSON.stringify(invalid), /fixture-contact|other\.com/);
  });
});

test('unauthorized usage never sends a request to the paid variant', async () => {
  let count = 0;
  await withProvider('xxapi-realtime', () => { count++; return record(input.domain); }, async call => {
    const { coverage } = await call('compare_domain_prices', input);
    assert.equal(coverage.partial, true);
  }, { DOMAIN_METERED_PROVIDERS: '' });
  assert.equal(count, 0);
});

// Based on SiteHost API 1.5 SRS domain_available, domain_tlds_available
// and get_domain_price at https://docs.sitehost.nz/api/v1.5/?path=/srs
test('SiteHost API-key-only query does not require a client ID or expose URLs', async () => {
  let target = '';
  await withProvider('sitehost', req => {
    target = req.url;
    return Response.json({ status: true, return: false, msg: 'private' });
  }, async call => {
    const reply = await call('compare_domain_prices', input);
    assert.equal(target, 'https://api.sitehost.nz/1.5/srs/domain_available.json?apikey=fixture&domain=sample.com');
    assert.equal(reply.comparison.status, 'unavailable');
    assert.doesNotMatch(JSON.stringify(reply), /private|fixture|apikey=/);
  });
});

test('SiteHost groups extensions, flags omissions, separates price from availability and verifies ideas', async () => {
  const urls: URL[] = [];
  await withProvider('sitehost', req => {
    const url = new URL(req.url);
    urls.push(url);
    if (url.pathname.endsWith('/get_domain_price.json')) {
      return Response.json({ status: true, return: { total_price: '28.90' } });
    }
    const domain = url.searchParams.get('domain');
    const ideas = url.searchParams.get('suggest') === '1';
    return Response.json({ status: true, return: { domain, available: domain !== input.domain,
      other: [{ domain: ideas ? 'sampletest.nz' : 'sample.nz', available: true }] } });
  }, async call => {
    const { ranking, coverage } = await call('assess_domain_candidates', {
      query: 'sample', domains: ['sample.com', 'sample.net', 'sample.nz'],
    });
    assert.equal(coverage.partial, true);
    assert.equal(urls[0].pathname, '/1.5/srs/domain_tlds_available.json');
    assert.equal(urls[0].searchParams.get('client_id'), '22');
    assert.equal(urls[0].searchParams.get('additional_tlds[1]'), 'nz');
    assert.equal(urls[1].searchParams.get('term'), '12');
    assert.equal(urls[1].searchParams.get('domain'), 'sample.nz');
    const byName = (name: string) => ranking.find((row: any) => row.domain === name);
    assert.equal(byName('sample.net').status, 'failed');
    const nz = byName('sample.nz');
    assert.equal(nz.availability, null);
    assert.equal(nz.availabilitySignals[0].source, 'sitehost');
    assert.equal(nz.quotes[0].registrationCost, 28.9);
    assert.equal(nz.quotes[0].registrar, 'sitehost');
    assert.equal(nz.quotes[0].currency, 'UNKNOWN');
    assert.equal(nz.cheapestQuote, null);
    const { results } = await call('discover_domain_options', { query: 'sample', tlds: ['com', 'nz'], maxResults: 3 });
    assert.deepEqual(results.find((r: any) => r.domain === 'sampletest.nz').suggestedBy, ['sitehost']);
    assert.ok(urls.some(u => u.searchParams.get('suggest') === '1'));
  }, { SITEHOST_CLIENT_ID: '22' });
});
