import test from 'node:test';
import assert from 'node:assert/strict';
import { withProvider } from './helpers.js';

// Synthetic minimal projections of the vendor OpenAPI and response examples
// referenced by ID in docs/providers/mcp-more.json. No recorded network traffic.
const domain = 'bluebird.com';
const query = 'blue bird';
const brief = {query, tlds: ['com'], maxResults: 4, maxBaseNames: 1, includeUnavailable: true};
const now = () => new Date().toISOString();
const usd = (amount: number) => ({currency: 'USD', amount});

function hasSuggestion(rows: {domain: string, suggestedBy: string[]}[], id: string) {
  assert.deepEqual(rows.find(row => row.domain === 'bluebirdnest.com')?.suggestedBy, [id]);
}

test('DomChecker bulk maps reordered IDNs, omits invalid rows and treats RDAP absence as inconclusive', async () => {
  const requests: Request[] = [];
  await withProvider('domchecker', async request => {
    requests.push(request);
    return Response.json({success: true, data: [
      {domain: 'пример.рф', punycode: 'xn--e1afmkfd.xn--p1ai', source: 'whois', status: 'taken'},
      {domain, source: 'rdap', status: 'available', price_rub: 915},
      {domain: 'bad.com', source: 'dns', status: 'unexpected'},
      {domain: 'other.com', punycode: 'mismatch.com', source: 'whois', status: 'taken'},
    ]});
  }, async call => {
    const {ranking, coverage} = await call('assess_domain_candidates', {
      query, domains: [domain, 'пример.рф', 'omitted.com', 'bad.com', 'mismatch.com'],
    });
    const byName = (name: string) => ranking.find((row: {domain: string}) => row.domain === name);
    const item = byName(domain);
    assert.equal(item.availability, null);
    assert.equal(item.availabilitySignals[0].source, 'domchecker');
    assert.equal(item.quotes[0].registrar, 'domchecker');
    assert.equal(item.quotes[0].currency, 'RUB');
    assert.equal(item.quotes[0].registrationCost, 915);
    assert.equal(item.quotes[0].exact, false);
    assert.equal(byName('xn--e1afmkfd.xn--p1ai').status, 'registered');
    assert.equal(byName('omitted.com').status, 'failed');
    assert.equal(byName('bad.com').status, 'failed');
    assert.equal(byName('mismatch.com').status, 'failed');
    assert.equal(coverage.partial, true);
  });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, 'https://domchecker.ru/api/v1/check.php');
  assert.equal(requests[0].method, 'POST');
  assert.deepEqual((await requests[0].json()).domains,
    [domain, 'xn--e1afmkfd.xn--p1ai', 'omitted.com', 'bad.com', 'mismatch.com']);
});

test('TLD Bench keyword suggestions and precise batch preserve observation time and distinct billing terms', async () => {
  const stamp = now();
  const requests: {path: string; args: unknown}[] = [];
  await withProvider('tldbench', async request => {
    const path = new URL(request.url).pathname;
    if (path === '/v1/tlds/com/prices') {
      requests.push({ path, args: null });
      return Response.json({tld: 'com', offers: [
        {registrar: { id: 'stale' }, tld: 'com', observed_at: stamp, stale: true,
          register: {price: usd(1), promo: false}, min_years: 1},
        {registrar: { id: 'porkbun' }, tld: 'com', observed_at: stamp, stale: false,
          register: {price: usd(11), promo: false}, transfer: {price: usd(9), promo: false}, min_years: 1,
          includes: {icann_fee: true}},
      ]});
    }
    const args = await request.json();
    requests.push({path, args});
    if (path === '/v1/suggest') return Response.json({suggestions: [{domain: 'bluebirdnest.com'}]});
    return Response.json({results: [
      {domain, status: 'registered', source: 'rdap', cached: false, checked_at: stamp},
      {domain: 'bluebirdnest.com', status: 'available', source: 'whois', cached: true, checked_at: stamp,
        cheapest: {registrar: {id: 'porkbun'}, observed_at: stamp, register: usd(9), renew: usd(12),
          first_payment: usd(21), min_years: 2, promo_first_year: true}},
    ]});
  }, async call => {
    const {results} = await call('discover_domain_options', brief);
    hasSuggestion(results, 'tldbench');
    const suggestion = results.find((r: {domain: string}) => r.domain !== domain);
    assert.equal(suggestion.availability, null);
    assert.equal(suggestion.availabilitySignals[0].source, 'tldbench');
    assert.equal(suggestion.availabilitySignals[0].checkedAt, stamp);
    assert.equal(suggestion.quotes[0].registrar, 'tldbench');
    assert.equal(suggestion.quotes[0].exact, false);
    assert.equal(suggestion.quotes[0].totalInitialCost, 21);
    assert.equal(suggestion.quotes[0].registrationCost, 9);
    assert.equal(suggestion.quotes[0].renewalCost, 12);
    const fallback = results.find((r: {domain: string}) => r.domain === domain);
    assert.equal(fallback.quotes[0].seller, 'porkbun');
    assert.equal(fallback.quotes[0].transferCost, 9);
    assert.equal(fallback.quotes[0].feesIncluded, undefined);
  });
  assert.deepEqual(requests, [
    {path: '/v1/suggest', args: {keywords: ['blue', 'bird'], tlds: ['com'], limit: 4}},
    {path: '/v1/availability', args: {domains: ['bluebirdnest.com', domain], mode: 'precise', with_prices: true}},
    {path: '/v1/tlds/com/prices', args: null},
  ]);
});

test('tld.expert separates sweeps, estimates, confirmed premium and sale listings', async () => {
  const urls: URL[] = [];
  const offer = {y1: 10, renewal: 12, registrar: 'example', source: 'table', checkedAt: now().slice(0, 10)};
  await withProvider('tld-expert', async request => {
    const url = new URL(request.url);
    urls.push(url);
    const name = url.searchParams.get('domain');
    if (url.pathname === '/api/prices') return Response.json({tld: url.searchParams.get('tld'),
      best_direct_buy: {reg: 'example', y1: 13, rn: 16, checked: now().slice(0,10)}});
    if (url.pathname.endsWith('/suggest')) return Response.json({rows: [{domain: 'bluebirdnest.com'}]});
    if (url.searchParams.has('registration')) return Response.json({domain, verdict: 'taken',
      registration: {domain, forSale: {claim: 'listed', key: 'afternic', askingPrice: usd(312)}}});
    if (name) return Response.json({domain: name, tld: 'com', verdict: 'likely'});
    return Response.json({rows: [
      {domain: 'bluebird.ai', tld: 'ai', verdict: 'premium', confidence: {registrars: 1},
        offer: {...offer, source: 'registrar', y1: 50, minYears: 2}},
      {domain, tld: 'com', verdict: 'available', confidence: {registrars: 2}, offer},
    ]});
  }, async call => {
    const {ranking} = await call('assess_domain_candidates', {query, domains: [domain, 'bluebird.ai']});
    const premium = ranking.find((r: {domain: string}) => r.domain === 'bluebird.ai');
    assert.equal(premium.availabilitySignals[0].source, 'tld-expert');
    assert.equal(premium.status, 'premium');
    assert.equal(premium.quotes[0].exact, true);
    assert.equal(premium.quotes[0].registrationCost, 50);
    assert.equal(premium.quotes[0].registrar, 'tld-expert');
    assert.equal(premium.cheapestQuote, null);
    const standard = ranking.find((r: {domain: string}) => r.domain === domain);
    assert.equal(standard.quotes[0].exact, false);
    assert.equal(standard.quotes[0].registrationCost, 10);
    assert.equal(standard.availability, true);
    const {results} = await call('discover_domain_options', brief);
    hasSuggestion(results, 'tld-expert');
    assert.equal(results[0].availability, null);
    assert.equal(results[0].quotes[0].exact, false);
    assert.equal(results[0].quotes[0].registrationCost, 13);
    const {listings} = await call('search_domain_listings', {query: domain});
    assert.equal(listings[0].price, 312);
    assert.equal(listings[0].provider, 'tld-expert');
    assert.equal(listings[0].upstream, 'afternic');
  });
  assert.equal(urls[0].searchParams.get('name'), 'bluebird');
  assert.equal(urls[0].searchParams.get('tlds'), 'com,ai');
  assert.equal(urls[1].searchParams.get('q'), query);
  assert.equal(urls.at(-1)?.searchParams.get('registration'), '1');
});

test('Wanmi authenticates a single name and converts fen to CNY, discarding stale snapshots', async () => {
  const requests: Request[] = [];
  await withProvider('wanmi', request => {
    const name = new URL(request.url).searchParams.get('domain');
    requests.push(request);
    return Response.json({state: 'ready', data: {mode: 'full_domain', normalizedQueryAscii: name,
      items: [{status: 'available', domainAscii: name, observedAt: now(), price: {
        provider: 'opensrs', status: name === domain ? 'priced' : 'stale', priceClass: 'standard',
        registrationPriceFen: 7123, minimumRegistrationYears: 1, renewalPriceFen: 8110,
        currency: 'CNY', tld: 'com', observedAt: now(),
      }}]}});
  }, async call => {
    const {comparison} = await call('compare_domain_prices', {domain});
    assert.equal(comparison.consensusAvailable, null);
    assert.equal(comparison.availabilitySignals[0].upstream, 'opensrs');
    const [q] = comparison.quotes;
    assert.equal(q.registrar, 'wanmi');
    assert.equal(q.currency, 'CNY');
    assert.equal(q.registrationCost, 71.23);
    assert.equal(q.renewalCost, 81.1);
    assert.equal(q.exact, false);
    const stale = await call('compare_domain_prices', {domain: 'next.com'});
    assert.deepEqual(stale.comparison.quotes, []);
  });
  assert.equal(requests[0].headers.get('authorization'), 'Bearer fixture');
  assert.equal(new URL(requests[0].url).pathname, '/open/v1/domain-availability');
});

test('eWhois prefix and WHOIS checks are separate from marketplace prices', async () => {
  const queries: string[] = [];
  await withProvider('ewhois', req => {
    const url = new URL(req.url);
    queries.push(url.pathname);
    const data = url.pathname.endsWith('/domains/search')
      ? {prefix: url.searchParams.get('q'), domains: ['bluebirdnest.com']}
      : url.pathname.endsWith('/marketplace/search')
        ? {domain, for_sale: true, listings: [{platform: 'aliyun', type: 'auction', price: 900, currency: 'CNY'},
          {platform: 'sedo', type: 'make_offer'}]}
        : {domain: url.pathname.split('/').pop(), registered: true, reserved: false};
    return Response.json({ok: true, data});
  }, async call => {
    const {results} = await call('discover_domain_options', brief);
    hasSuggestion(results, 'ewhois');
    assert.equal(results[0].availabilitySignals[0].source, 'ewhois');
    assert.equal(results[0].availability, false);
    assert.deepEqual(results[0].quotes, []);
    const {listings} = await call('search_domain_listings', {query: domain});
    assert.equal(listings.length, 2);
    assert.equal(listings[0].provider, 'ewhois');
    assert.equal(listings[0].upstream, 'alibaba-cloud');
    assert.equal(listings[0].price, 900);
    assert.equal(listings[1].price, undefined);
  });
  assert.equal(queries[0], '/v1/domains/search');
  assert.equal(queries.at(-1), '/v1/marketplace/search');
});

test('DC5 only reports explicit registry identifiers and ignores unrequested contact fields', async () => {
  let url = '';
  const cachedAt = '2003-01-01T01:00:00Z';
  await withProvider('dc5-whois', req => {
    url = req.url;
    const name = new URL(url).searchParams.get('query');
    return Response.json({type: 'domain', query: name, timestamp: now(), domain: {
      domain: name, registry_domain_id: 'D-01', entities: [{name: 'private-contact'}]},
      sources: [{type: 'rdap', status: 'success', cached_at: name === domain ? undefined : cachedAt}]});
  }, async call => {
    const old = await call('compare_domain_prices', {domain: 'cached.com'});
    assert.equal(old.comparison.availabilitySignals[0].checkedAt, cachedAt);
    assert.equal(old.comparison.consensusAvailable, null);
    const {comparison} = await call('compare_domain_prices', {domain});
    assert.equal(comparison.availabilitySignals[0].source, 'dc5-whois');
    assert.equal(comparison.status, 'registered');
    assert(!JSON.stringify(comparison).includes('private-contact'));
  });
  assert.equal(url, 'https://whois.dc5.tech/api/v1/domain?query=' + domain);
});

test('TLDMath catalog never sends a domain and never enters the exact ranking', async () => {
  let url = '';
  await withProvider('tldmath', req => {
    url = req.url;
    return Response.json({tld: 'com', rows: [{registrar: 'porkbun', registration: 9, renewal: 16,
      transfer: null, minYears: 1, upfront: 9, promo: true, fetchedAt: now()}]});
  }, async call => {
    const {comparison} = await call('compare_domain_prices', {domain});
    assert.equal(comparison.quotes[0].registrar, 'tldmath');
    assert.equal(comparison.quotes[0].exact, false);
    assert.equal(comparison.quotes[0].renewalCost, 16);
    assert.equal(comparison.quotes[0].transferCost, undefined);
    assert.equal(comparison.cheapestQuote, null);
  });
  assert.equal(url, 'https://www.tldmath.com/api/tld/com');
});

test('Findadomain feed matches locally without sending the brief', async () => {
  const urls: string[] = [];
  await withProvider('findadomain', req => {
    urls.push(req.url);
    return Response.json({categories: [
      {category: 'Birds', names: [{domain: 'bluebirdnest.com', name: 'Nest'}]},
      {category: 'Retail', names: [{domain: 'shop.com', name: 'Shop'}]},
    ]});
  }, async call => {
    const {results} = await call('discover_domain_options', brief);
    hasSuggestion(results, 'findadomain');
    assert.deepEqual(results.find((r: {domain: string}) => r.domain === 'bluebirdnest.com').suggestionCredits,
      [{provider: 'findadomain', url: 'https://findadomain.name/feeds/startup-names.json'}]);
    assert.equal(JSON.stringify(results).includes('shop.com'), false);
  });
  assert.deepEqual(urls, ['https://findadomain.name/feeds/startup-names.json']);
});

test('TLDix uses header auth, fresh lookup and a matching registry record', async () => {
  const requests: Request[] = [];
  await withProvider('tldix', req => {
    requests.push(req);
    return Response.json({success: true, domain, registered: true});
  }, async call => {
    const {comparison} = await call('compare_domain_prices', {domain});
    assert.equal(comparison.availabilitySignals[0].source, 'tldix');
    assert.equal(comparison.status, 'registered');
    assert.equal(comparison.consensusAvailable, false);
  });
  assert.equal(requests[0].headers.get('x-api-key'), 'fixture');
  assert.equal(requests[0].url, 'https://tldix.com/api/v1/domain/' + domain + '?refresh=true');
});
