import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AvailabilitySignal, DomainComparison } from '../src/types.js';
import { withProvider } from './helpers.js';

// Synthetic wire examples based on the operation schemas, CLI fields and
// Namedrop's published /check example linked in docs/providers/branding.json.
// No report, lookup or credential was captured from a production service.
type Candidate = { domain: string; suggestedBy: string[]; availabilitySignals: AvailabilitySignal[] };

test('Scout My Name sends permitted endings, verifies suggestions separately and ignores suggested prices', async () => {
  const queries: unknown[] = [];
  const checks: string[] = [];
  await withProvider('scout-my-name', async request => {
    const url = new URL(request.url);
    if (request.method === 'POST') {
      queries.push([request.url, await request.json()]);
      return Response.json({ suggestions: [
        { domain: 'copperfox.com', tld: '.com', is_available: true, best_price: 1 },
        { domain: 'copperfox.net', tld: '.net', is_available: true },
        { domain: 'private words', tld: '.com', is_available: true },
      ], total_found: 3, search_metadata: {} });
    }
    checks.push(url.pathname);
    const domain = url.pathname.split('/').at(-1);
    return Response.json({ domain, status: domain === 'copperfox.com' ? 'taken' : 'free' });
  }, async call => {
    const { results } = await call('discover_domain_options', {
      query: 'fox', tlds: ['com'], includeUnavailable: true, maxResults: 10, maxBaseNames: 3,
    });
    const suggested = results.find((item: Candidate) => item.domain === 'copperfox.com');
    assert.deepEqual(suggested.suggestedBy, ['scout-my-name']);
    assert.equal(suggested.availability, false);
    assert.equal(suggested.availabilitySignals[0].source, 'scout-my-name');
    assert.equal(suggested.availabilitySignals[0].evidence, 'rdap');
    assert.equal(suggested.cheapestQuote, null);
    assert.equal(results.find((item: Candidate) => item.domain === 'fox.com').availability, null);
  });
  assert.deepEqual(queries, [['https://api.scoutmyname.com/api/v1/domains/suggest', {
    description: 'fox', tlds: ['.com'], max_results: 10,
  }]]);
  assert.ok(checks.includes('/api/v1/domains/check/copperfox.com'));
  assert.ok(checks.every(name => name.endsWith('.com')));
});

test('CheckNewBrands public keyword and exact checks preserve cache timestamps without sending credentials', async () => {
  const stamp = '2026-09-12T14:00:00Z';
  const calls: string[] = [];
  await withProvider('checknewbrands', async request => {
    calls.push(request.url);
    assert.equal(request.headers.get('X-API-Key'), null);
    if (request.method === 'GET') return Response.json({
      data: { seed: 'fox', suggestions: [{ name: 'FoxFly' }, { name: 'https://example.com' }] },
    });
    const { name } = await request.json();
    return Response.json({ data: { name, checkedAt: stamp, domains: [
      { fullDomain: name + '.com', available: false }, { fullDomain: name + '.net', available: true },
    ] } });
  }, async call => {
    const { results } = await call('discover_domain_options', {
      query: 'fox', tlds: ['com'], maxResults: 5, maxBaseNames: 1, includeUnavailable: true,
    });
    const item = results.find((row: Candidate) => row.domain === 'foxfly.com');
    assert.deepEqual(item.suggestedBy, ['checknewbrands']);
    const signal = item.availabilitySignals[0];
    assert.deepEqual([signal.source, signal.evidence, signal.status, signal.checkedAt],
      ['checknewbrands', 'indexed', 'unavailable', stamp]);
    assert.equal(item.availability, null);
  }, { CHECKNEWBRANDS_API_KEY: 'unused' });
  assert.deepEqual(calls, [
    'https://api.checknewbrands.com/api/v1/public/suggestions?name=fox&industry=general',
    'https://api.checknewbrands.com/api/v1/public/check',
    'https://api.checknewbrands.com/api/v1/public/check',
  ]);
});

test('Business batch limits disclosure by suffix and exposes partial, reordered domain findings', async () => {
  const captured: unknown[] = [];
  await withProvider('checknewbrands-business', async request => {
    const body = await request.json();
    captured.push([request.url, request.method, request.headers.get('X-API-Key') === process.env.CHECKNEWBRANDS_API_KEY, body]);
    const extension = body.domainExtensions[0];
    return Response.json({ data: { results: body.names.filter((name: string) => name !== 'missing').reverse()
      .map((name: string) => ({
        name: name.toUpperCase(), domains: [{ extension, available: name !== 'sample' }],
      })), adRequired: false } });
  }, async call => {
    const { ranking, coverage } = await call('assess_domain_candidates', {
      query: 'sample', domains: ['sample.com', 'absent.com', 'check.com.br', 'missing.com', 'unsupported.xyz'],
    });
    const info = (name: string) => ranking.find((row: Candidate) => row.domain === name).availabilitySignals[0];
    assert.equal(info('sample.com').source, 'checknewbrands-business');
    assert.equal(info('sample.com').status, 'unavailable');
    assert.equal(info('check.com.br').available, null);
    assert.equal(info('absent.com').status, 'unknown');
    assert.equal(info('missing.com').status, 'failed');
    assert.equal(info('unsupported.xyz').status, 'unsupported');
    assert.equal(coverage.partial, true);
  });
  const base = ['https://api.checknewbrands.com/api/v1/check', 'POST', true];
  assert.deepEqual(captured, [
    [...base, { names: ['sample', 'absent', 'missing'], domainExtensions: ['.com'], platforms: [] }],
    [...base, { names: ['check'], domainExtensions: ['.com.br'], platforms: [] }],
  ]);
});

test('Namedrop uses the API only for one explicit .com and never elevates a brand verdict', async () => {
  const captured: unknown[] = [];
  await withProvider('namedrop', async request => {
    const { name } = await request.json();
    captured.push([request.url, request.method, request.headers.get('Authorization') ===
      'Bearer ' + process.env.NAMEDROP_API_KEY, name]);
    return Response.json({
      endpoint: 'check', name, checked_at: new Date().toISOString(), status: 'Problem',
      domain: { status: 'OK', line: (name === 'other' ? 'mismatch' : name) + '.com is available, $10 a year.' },
      trademarks: { status: 'Problem', line: 'raw trademark data' },
    });
  }, async call => {
    const lookup = async (domain: string): Promise<DomainComparison> =>
      (await call('compare_domain_prices', { domain })).comparison;
    const sample = await lookup('sample.com');
    assert.equal(sample.consensusAvailable, null);
    assert.equal(sample.availabilitySignals[0].source, 'namedrop');
    assert.equal(sample.availabilitySignals[0].status, 'unknown');
    assert.equal(sample.quotes.length, 0);
    assert.ok(!JSON.stringify(sample).includes('raw trademark data'));
    assert.equal((await lookup('other.com')).status, 'failed');
    assert.equal((await lookup('sample.org')).status, 'unsupported');
    await call('discover_domain_options', { query: 'private brief' });
  });
  const base = ['https://namedrop.cc/api/v1/check', 'POST', true];
  assert.deepEqual(captured, [[...base, 'sample'], [...base, 'other']]);
});

test('Hivex rechecks indexed .si names, discards stale registration evidence and separates offers', async () => {
  const requests: string[] = [];
  const stale = '2025-01-01T00:00:00Z';
  await withProvider('hivex', async request => {
    requests.push(request.url);
    const { pathname, searchParams } = new URL(request.url);
    if (pathname === '/api/v1/names') return Response.json({ results: [
      { domain: 'foxleaf.si', status: 'free' }, { domain: 'foxbay.si', status: 'likely_free' },
    ] });
    if (pathname === '/api/v1/premium') return Response.json({ domains: [
      { domain: 'foxleaf.si', buy: 'buy_now_or_offer', price_usd: 900, min_offer_usd: 700 },
      { domain: 'foxcode.si', buy: 'offer_only', price_usd: null, min_offer_usd: 300 },
      { domain: 'foxcode.com', buy: 'offer_only', price_usd: null },
      { domain: 'other.si', buy: 'offer_only', price_usd: null },
    ] });
    const domain = searchParams.get('domain');
    return Response.json({ domain, status: domain === 'foxbay.si' ? 'available' : 'registered',
      checked_at: domain === 'stale.si' ? stale : new Date().toISOString(), registered_at: null });
  }, async call => {
    const { results } = await call('discover_domain_options', {
      query: 'fox', tlds: ['si'], maxBaseNames: 1, maxResults: 5, includeUnavailable: true,
    });
    const find = (domain: string) => results.find((row: Candidate) => row.domain === domain);
    assert.deepEqual(find('foxleaf.si').suggestedBy, ['hivex']);
    assert.equal(find('foxleaf.si').availabilitySignals[0].source, 'hivex');
    assert.equal(find('foxleaf.si').availability, false);
    assert.equal(find('foxbay.si').availability, null);
    assert.equal((await call('compare_domain_prices', { domain: 'stale.si' })).comparison.consensusAvailable, null);
    const { listings } = await call('search_domain_listings', { query: 'fox', tlds: ['si'] });
    assert.equal(listings.length, 2);
    assert.deepEqual([listings[0].provider, listings[0].currency, listings[0].price, listings[0].minimumOffer],
      ['hivex', 'USD', 900, 700]);
    assert.equal(listings[1].price, undefined);
    assert.equal(listings[1].minimumOffer, 300);
  });
  assert.equal(requests[0], 'https://hivex.si/api/v1/names?q=fox&limit=5');
  assert.ok(requests.includes('https://hivex.si/api/v1/check?domain=foxleaf.si'));
  assert.equal(requests.at(-1), 'https://hivex.si/api/v1/premium');
});
