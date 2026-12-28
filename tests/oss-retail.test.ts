// Synthetic public-tool fixtures. Operation specs, published SDK examples and
// envelope limitations are recorded in docs/providers/oss-retail.json.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { withProvider } from './helpers.js';

const domain = 'sample.com';
const discover = { query: 'sample', maxBaseNames: 2, maxResults: 5, tlds: ['com'], includeUnavailable: true };

function suggestion(results: any[], provider: string) {
  const candidate = results.find(row => row.domain === 'sampleplus.com');
  assert.deepEqual(candidate?.suggestedBy, [provider]);
  assert.equal(candidate.availability, null);
  return candidate;
}

test('Bloomfilter groups TLDs per label, attributes missing names and keeps USDC estimates separate', async () => {
  const calls: Request[] = [];
  await withProvider('bloomfilter', async req => {
    calls.push(req);
    const url = new URL(req.url);
    if (url.pathname === '/domains/search') {
      const label = url.searchParams.get('query');
      return Response.json({ query: label, results: [
        { domain: label + '.io', tld: 'io', available: false },
        { domain: label + '.com', tld: 'com', available: true },
      ] });
    }
    return Response.json({ tld: url.pathname.split('/').at(-1), currency: 'USDC',
      registration_price_usd: '13.95', renewal_price_usd: '14.00', transfer_price_usd: '12' });
  }, async call => {
    const domains = [domain, 'sample.io', 'sample.net', 'other.com'];
    const { ranking, coverage } = await call('assess_domain_candidates', { domains, query: 'sample' });
    const row = (name: string) => ranking.find((entry: any) => entry.domain === name);
    assert.equal(row(domain).availabilitySignals[0].source, 'bloomfilter');
    assert.equal(row(domain).availabilitySignals[0].status, 'available');
    assert.equal(row(domain).availability, null);
    assert.equal(row('sample.io').availability, false);
    assert.equal(row('sample.net').availabilitySignals[0].status, 'failed');
    assert.equal(row('other.com').availabilitySignals[0].status, 'available');
    const quote = row(domain).quotes[0];
    assert.equal(quote.registrar, 'bloomfilter');
    assert.equal(quote.currency, 'USDC');
    assert.equal(quote.registrationCost, 13.95);
    assert.equal(quote.renewalCost, 14);
    assert.equal(quote.transferCost, 12);
    assert.equal(quote.exact, false);
    assert.equal(row(domain).cheapestQuote, null);
    assert.equal(coverage.partial, true);
    assert.equal(calls.length, 5);
    assert.equal(calls[0].url, 'https://api.bloomfilter.xyz/domains/search?query=sample&tlds=com%2Cio%2Cnet');
    assert.equal(calls[1].url, 'https://api.bloomfilter.xyz/domains/search?query=other&tlds=com');
    assert.ok(calls.every(r => r.method === 'GET' && !r.headers.has('authorization')));
  });
});

test('Bloomfilter propagates Retry-After when a later label in a native batch is throttled', async () => {
  let calls = 0;
  await withProvider('bloomfilter', async () => {
    calls++;
    if (calls === 1) return Response.json({ query: 'sample', results: [{ domain, tld: 'com', available: false }] });
    return new Response(null, { status: 429, headers: { 'Retry-After': '42' } });
  }, async call => {
    const domains = [domain, 'other.com', 'third.com'];
    const { coverage } = await call('assess_domain_candidates', { domains, query: 'sample' });
    assert.ok(coverage.issues.some((issue: any) => issue.provider === 'bloomfilter' && issue.operation === 'check'
      && issue.httpStatus === 429 && issue.retryAfter === 42));
    await call('compare_domain_prices', { domain: 'fourth.com' });
    assert.equal(calls, 2);
  });
});

test('NameMyApp public native POST suppresses proposals and ambiguous aftermarket pricing', async () => {
  const calls: Request[] = [];
  await withProvider('namemyapp', async req => {
    calls.push(req);
    return Response.json({ results: [
      { domain: 'other.com', available: true, priceUsd: 900, isPremium: true },
      { domain: 'SAMPLE.COM.', available: true, isPremium: false, priceUsd: 11, currency: 'usd', renewalPrice: '$13.50' },
      { domain: 'invalid.com', available: 'yes', priceUsd: -3 },
    ] });
  }, async call => {
    const domains = [domain, 'other.com', 'invalid.com'];
    const { ranking } = await call('assess_domain_candidates', { query: 'sample', domains });
    const row = (name: string) => ranking.find((entry: any) => entry.domain === name);
    const quote = row(domain).quotes[0];
    assert.equal(row(domain).availabilitySignals[0].source, 'namemyapp');
    assert.equal(row(domain).availability, null);
    assert.equal(quote.registrar, 'namemyapp');
    assert.equal(quote.currency, 'USD');
    assert.equal(quote.exact, true);
    assert.equal(quote.reportedAmount, 11);
    assert.equal(quote.renewalCost, 13.5);
    assert.equal(quote.minimumRegistrationYears, 1);
    assert.equal(row('invalid.com').availabilitySignals[0].status, 'failed');
    assert.equal(row('other.com').availabilitySignals[0].status, 'unknown');
    assert.deepEqual(row('other.com').quotes, []);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://namemy.app/api/public/domains/check');
    assert.equal(calls[0].method, 'POST');
    assert.deepEqual(await calls[0].json(), { names: domains, withProposal: false });
    assert.equal(calls[0].headers.has('authorization'), false);
  });
});

test('NameMyApp signs only generation requests and rechecks names without secrets', async () => {
  const calls: Request[] = [];
  await withProvider('namemyapp', async req => {
    calls.push(req.clone());
    if (req.url.endsWith('/names/generate')) return Response.json({
      results: [{ tldOptions: [{ domain: 'sampleplus.com', available: true }] }],
    });
    const { names } = await req.json();
    return Response.json({ results: names.map((name: string) => ({ domain: name, available: true })) });
  }, async call => {
    const { results } = await call('discover_domain_options', discover);
    const candidate = suggestion(results, 'namemyapp');
    assert.equal(candidate.availabilitySignals[0].source, 'namemyapp');
    assert.equal(calls[0].url, 'https://namemy.app/api/v1/names/generate');
    assert.deepEqual(await calls[0].json(), { description: 'sample', tlds: ['.com'], count: 5 });
    assert.equal(calls[0].headers.get('authorization'), 'Bearer fixture');
    assert.equal(calls[1].headers.has('authorization'), false);
  }, { NAMEMYAPP_API_KEY: 'fixture' });
});

test('NameMyApp recognizes v1 label and suffix results and never retries metered generation', async () => {
  let generations = 0;
  await withProvider('namemyapp', async req => {
    if (req.url.endsWith('/names/generate')) {
      generations++;
      if (generations > 1) return new Response(null, { status: 503 });
      return Response.json({ results: [
        { name: 'sampleplus', domains: [{ tld: '.com', available: true }] },
        { name: 'unrelated', domains: [{ tld: 'org', available: true }, { tld: 'com', available: false }] },
      ] });
    }
    const { names } = await req.json();
    return Response.json({ results: names.map((name: string) => ({ domain: name, available: true })) });
  }, async call => {
    const { results } = await call('discover_domain_options', discover);
    suggestion(results, 'namemyapp');
    assert.ok(!JSON.stringify(results).includes('unrelated'));
    const { coverage } = await call('discover_domain_options', discover);
    assert.equal(coverage.partial, true);
    assert.equal(generations, 2);
  }, { NAMEMYAPP_API_KEY: 'fixture' });
});

test('NameMyApp keeps public checks available when metered generation is disabled', async () => {
  const requests: Request[] = [];
  await withProvider('namemyapp', async req => {
    requests.push(req);
    const { names } = await req.json();
    return Response.json({ results: names.map((name: string) => ({ domain: name, available: true })) });
  }, async call => {
    const { results, coverage, providerStatuses } = await call('discover_domain_options', discover);
    assert.deepEqual(providerStatuses[0].meteredOperations, ['suggest']);
    assert.deepEqual(providerStatuses[0].usable, ['check', 'batch', 'quote']);
    assert.ok(coverage.issues.some((issue: any) => issue.provider === 'namemyapp' && issue.operation === 'suggest'
      && issue.reason === 'Metered access disabled'));
    assert.equal(results[0].availabilitySignals[0].source, 'namemyapp');
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, 'https://namemy.app/api/public/domains/check');
    assert.equal(requests[0].headers.has('authorization'), false);
  }, { NAMEMYAPP_API_KEY: 'fixture', DOMAIN_METERED_PROVIDERS: '' });
});

test('NoClick searches and verifies suggestions, with term totals distinct from annual rates', async () => {
  const calls: Request[] = [];
  await withProvider('noclick', async req => {
    calls.push(req);
    const name = new URL(req.url).searchParams.get('q');
    return Response.json({ data: [
      { name: name === 'sample' ? 'sampleplus.com' : name, available: true, premium: false,
        min_years: name === 'sample.ai' ? 2 : 1, price_usd: 40, renewal_usd: 43 },
    ] });
  }, async call => {
    const { comparison } = await call('compare_domain_prices', { domain: 'sample.ai' });
    assert.equal(comparison.availabilitySignals[0].source, 'noclick');
    assert.equal(comparison.availabilitySignals[0].evidence, 'registrar');
    const quote = comparison.quotes[0];
    assert.equal(quote.registrar, 'noclick');
    assert.equal(quote.exact, true);
    assert.equal(quote.totalInitialCost, 40);
    assert.equal(quote.minimumRegistrationYears, 2);
    assert.equal(quote.renewalTermCost, 43);
    assert.equal(quote.registrationCost, undefined);
    assert.equal(quote.renewalCost, undefined);
    const { results } = await call('discover_domain_options', discover);
    assert.equal(suggestion(results, 'noclick').quotes[0].renewalCost, 43);
    assert.equal(calls[0].url, 'https://api.noclick.com/v1/domains/search?q=sample.ai&limit=1');
    assert.equal(calls[1].url, 'https://api.noclick.com/v1/domains/search?q=sample&limit=5&tlds=com');
    assert.ok(calls.every(req => req.method === 'GET' && req.headers.get('authorization') === 'Bearer fixture'));
  });
});

test('ThatMgmt preserves inclusive fees, routes tenant-only suggestions separately', async () => {
  const calls: Request[] = [];
  await withProvider('thatmgmt', async req => {
    calls.push(req);
    if (req.url.includes('/suggestions?')) return Response.json({ suggestions: [{ domain: 'sampleplus.com' }] });
    return Response.json({ domain: new URL(req.url).searchParams.get('domain'), action: 'public.quote',
      periodYears: 1, currency: 'USD', available: true, platformCutCents: 12, totalCents: 1212 });
  }, async call => {
    const { results } = await call('discover_domain_options', discover);
    const candidate = suggestion(results, 'thatmgmt');
    assert.equal(candidate.availabilitySignals[0].source, 'thatmgmt');
    const quote = candidate.quotes[0];
    assert.equal(quote.registrar, 'thatmgmt');
    assert.equal(quote.currency, 'USD');
    assert.equal(quote.registrationCost, 12.12);
    assert.equal(quote.totalInitialCost, 12.12);
    assert.equal(quote.mandatoryFees, 0.12);
    assert.equal(quote.feesIncluded, true);
    assert.equal(quote.exact, true);
    assert.equal(calls[0].url, 'https://api.thatmgmt.com/v1/domains/suggestions?query=sample&tlds=com&pageSize=5');
    assert.equal(calls[0].headers.get('authorization'), 'Bearer fixture');
    assert.ok(calls.slice(1).every(req => req.method === 'GET' && !req.headers.has('authorization')
      && req.url.startsWith('https://api.thatmgmt.com/v1/public/quote?domain=') && req.url.endsWith('&period=1')));
  }, { TMGMT_API_KEY: 'fixture' });
});

test('BorgLayer isolates marketplace prices in micro-USDC from suggestions', async () => {
  const calls: Request[] = [];
  await withProvider('borglayer', async req => {
    calls.push(req);
    if (req.url.includes('/search?')) return Response.json([{ domain: 'sampleplus.com' }]);
    return Response.json({ listings: [
      { domain_name: 'sampleplus.com', price_micro: 12_500_000, currency: 'USDC' },
      { domain_name: 'other.com', price_micro: 9, currency: 'USDC' },
      { domain_name: 'sample.com', price_micro: -1, currency: 'USDC' },
    ] });
  }, async call => {
    const { results } = await call('discover_domain_options', discover);
    assert.deepEqual(suggestion(results, 'borglayer').quotes, []);
    const { listings, coverage } = await call('search_domain_listings', { query: 'sample', tlds: ['com'] });
    assert.equal(listings.length, 1);
    assert.equal(listings[0].provider, 'borglayer');
    assert.equal(listings[0].domain, 'sampleplus.com');
    assert.equal(listings[0].price, 12.5);
    assert.equal(listings[0].currency, 'USDC');
    assert.equal(coverage.partial, true);
    assert.equal(calls[0].url, 'https://api.borglayer.com/api/v1/search?q=sample');
    assert.equal(calls[1].url, 'https://api.borglayer.com/api/v1/marketplace/listings?limit=100&offset=0');
    assert.ok(calls.every(req => req.method === 'GET' && req.headers.get('authorization') === 'Bearer fixture'));
  });
});

test('SEO Backlinks filters latest drops locally, ignores off-topic domains and rejects injected dates', async () => {
  const calls: Request[] = [];
  await withProvider('seo-backlinks', async req => {
    calls.push(req);
    if (calls.length === 3) return Response.json({ days: [{ date: '../outside' }] });
    if (calls.length === 1) return Response.json({ days: [{ date: '2026-12-26' }] });
    return Response.json({ date: '2026-12-26', preview: [
      { domain: 'sampleplus.com' }, { domain: 'sample.org' }, { domain: 'other.com' },
    ] });
  }, async call => {
    const { results } = await call('discover_domain_options', discover);
    assert.deepEqual(suggestion(results, 'seo-backlinks').availabilitySignals, []);
    assert.equal(calls[0].url, 'https://api.seo-backlinks.net/drops/recent?limit=1');
    assert.equal(calls[1].url, 'https://api.seo-backlinks.net/drops/2026-12-26/available-bl-preview');
    const { coverage } = await call('discover_domain_options', discover);
    assert.equal(coverage.partial, true);
    assert.equal(calls.length, 3);
    assert.ok(calls.every(req => req.headers.get('x-api-key') === 'fixture'));
  });
});

test('InstaDomain treats both RDAP outcomes as inconclusive and keeps affiliate links out of results', async () => {
  const calls: Request[] = [];
  await withProvider('instadomain', async req => {
    calls.push(req.clone());
    if (req.method === 'POST') {
      const { domains } = await req.json();
      return Response.json({
        taken: [{ domain: domains[1], available: false }],
        available: [{ domain: domains[0], available: true, affiliate: 'irrelevant' }],
      });
    }
    if (req.url.includes('/suggest?')) return Response.json({
      available: [{ domain: 'sampleplus.com', available: true }],
    });
    return Response.json({ domain, available: true, price_cents: 1812 });
  }, async call => {
    const { comparison } = await call('compare_domain_prices', { domain });
    assert.equal(comparison.consensusAvailable, null);
    assert.equal(comparison.quotes[0].registrationCost, 18.12);
    assert.equal(comparison.quotes[0].registrar, 'instadomain');
    assert.equal(comparison.quotes[0].exact, true);
    assert.equal(comparison.cheapestQuote, null);
    const domains = [domain, 'other.net'];
    const { ranking } = await call('assess_domain_candidates', { domains, query: 'sample' });
    assert.ok(ranking.every((entry: any) => entry.availability === null &&
      entry.availabilitySignals[0].evidence === 'rdap' && entry.availabilitySignals[0].source === 'instadomain'));
    assert.equal(JSON.stringify(ranking).includes('irrelevant'), false);
    const { results } = await call('discover_domain_options', discover);
    suggestion(results, 'instadomain');
    assert.equal(calls[0].url, 'https://instadomain.fly.dev/check/sample.com');
    assert.equal(calls[1].url, 'https://instadomain.fly.dev/check');
    assert.deepEqual(await calls[1].json(), { domains });
    assert.equal(calls[2].url, 'https://instadomain.fly.dev/suggest?keyword=sample');
    assert.ok(calls.every(req => !req.headers.has('authorization')));
  });
});

test('Kleap sends dotted extensions and ignores cross-label, unavailable or unsupported prices', async () => {
  const requests: Request[] = [];
  await withProvider('kleap', async req => {
    requests.push(req);
    return Response.json({ results: [
      { domain: 'other.net', status: 'free', price: 1, currency: 'USD' },
      { domain: 'sample.net', status: 'active' },
      { domain: 'sample.org', status: 'free', purchasable: false, price: 4, currency: 'EUR' },
      { domain: 'SAMPLE.COM.', status: 'free', purchasable: true, price: '18.90', currency: 'CHF' },
    ] });
  }, async call => {
    const domains = [domain, 'sample.net', 'sample.org'];
    const { ranking } = await call('assess_domain_candidates', { domains, query: 'sample' });
    const row = (name: string) => ranking.find((entry: any) => entry.domain === name);
    assert.equal(row(domain).availabilitySignals[0].source, 'kleap');
    assert.equal(row(domain).availability, null);
    assert.equal(row(domain).quotes[0].registrar, 'kleap');
    assert.equal(row(domain).quotes[0].reportedAmount, 18.9);
    assert.equal(row(domain).quotes[0].currency, 'CHF');
    assert.equal(row(domain).quotes[0].exact, true);
    assert.equal(row(domain).cheapestQuote, null);
    assert.equal(row('sample.net').availability, false);
    assert.equal(row('sample.org').availabilitySignals[0].status, 'unsupported');
    assert.deepEqual(row('sample.org').quotes, []);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].method, 'POST');
    assert.equal(requests[0].url, 'https://kleap.co/api/v1/domains/search');
    assert.deepEqual(await requests[0].json(), { query: 'sample', tlds: ['.com', '.net', '.org'] });
    assert.equal(requests[0].headers.get('authorization'), 'Bearer fixture');
  });
});
