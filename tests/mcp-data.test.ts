import test from 'node:test';
import assert from 'node:assert/strict';
import { withProvider } from './helpers.js';
import { mockMcp } from './fixtures/mcp/mock.js';

// Synthetic examples derived from the API documents, first-party MCP implementations
// and SDK schemas cited per ID in docs/providers/mcp-data.json. No network recordings.
const first = 'sample.com';
const second = 'sample.ai';
const shortlist = { query: 'sample', domains: [first, second] };
const discovery = { query: 'sample', tlds: ['com'], maxBaseNames: 1, maxResults: 3, includeUnavailable: true };

function suggested(result: any, provider: string, domain = 'mysample.com') {
  assert.ok(result.results.some((r: any) => r.domain === domain && r.suggestedBy.includes(provider)), provider);
}

function signal(r: any, provider: string, domain = first) {
  const entry = r.comparison ?? r.ranking.find((d: any) => d.domain === domain);
  assert.equal(entry.availabilitySignals[0].source, provider);
  return entry.availabilitySignals[0];
}

function quote(r: any, provider: string, domain = first) {
  const entry = r.comparison ?? r.ranking.find((d: any) => d.domain === domain);
  assert.equal(entry.quotes[0].registrar, provider);
  return entry.quotes[0];
}

function listing(r: any, provider: string) {
  assert.equal(r.listings[0].provider, provider);
  assert.equal(r.listings[0].domain, first);
  return r.listings[0];
}

test('OrbitFour preserves ICANN-inclusive two-year premium total, omissions and advisory suggestions', async () => {
  const calls: string[] = [];
  await withProvider('orbitfour', req => {
    const url = new URL(req.url);
    calls.push(url.pathname + url.search);
    if (url.pathname.endsWith('/search')) return Response.json({ suggestions: [{ name: 'mysample.com' }] });
    if (url.pathname.includes('/pricing/')) return Response.json({ data: {
      tld: 'com', min_years: 1, registration_total: '12.20', icann_fee: '0.20',
    } });
    return Response.json({ domains: [
      { name: second, available: true, currency: 'USD', premium: true, min_years: 2,
        registration: '85.00', renewal_total: '95.00', icann_fee: '0.00', pricing_source: 'registry',
        first_term: { years: 2, total: '170.00' } },
      { name: 'SAMPLE.COM.', available: false, reason: 'reserved' },
      { name: 'mysample.com', available: true, pricing_source: 'unconfirmed' },
    ] });
  }, async call => {
    const r = await call('assess_domain_candidates', { ...shortlist, domains: [first, second, 'omitted.com'] });
    assert.equal(signal(r, 'orbitfour', second).status, 'premium');
    assert.equal(quote(r, 'orbitfour', second).totalInitialCost, 170);
    assert.equal(quote(r, 'orbitfour', second).exact, true);
    assert.equal(signal(r, 'orbitfour').status, 'reserved');
    assert.equal(quote(r, 'orbitfour').registrationCost, 12.2);
    assert.equal(quote(r, 'orbitfour').exact, false);
    assert.equal(signal(r, 'orbitfour', 'omitted.com').status, 'failed');
    suggested(await call('discover_domain_options', discovery), 'orbitfour');
  });
  assert.equal(calls[0], '/api/v1/domains/check?names=sample.com,sample.ai,omitted.com');
  assert.ok(calls.includes('/api/v1/domains/search?q=sample&tlds=com&limit=3'));
});

test('TLDers separates catalog, unknown zeros and RDAP/WHOIS fallback', async () => {
  let batch, authorized = false;
  await withProvider('tlders', async req => {
    if (req.method === 'POST') {
      authorized = req.headers.get('authorization') === 'Bearer fixture';
      batch = await req.json();
      return Response.json({ data: [{ domain: second, available: true }, { domain: first, available: false }] });
    }
    return Response.json({ data: { tld: req.url.split('/').pop(), currentPrices: [
      { priceRegister: 0, currency: 'USD' }, { priceRegister: 12, priceRenew: 0, currency: 'USD', registrar: { name: 'Shop' } },
    ] } });
  }, async call => {
    const r = await call('assess_domain_candidates', shortlist);
    assert.equal(signal(r, 'tlders', second).available, null);
    assert.equal(signal(r, 'tlders').status, 'registered');
    assert.equal(quote(r, 'tlders').renewalCost, undefined);
    assert.equal(quote(r, 'tlders').seller, 'Shop');
    assert.equal(quote(r, 'tlders').registrationCost, 12);
    assert.equal(quote(r, 'tlders').exact, false);
  });
  assert.ok(authorized);
  assert.deepEqual(batch, { domains: shortlist.domains });
});

test('domaincheck.best keeps indexed comparison and exact resale separate', async () => {
  const targets: string[] = [];
  await withProvider('domaincheck-best', req => {
    targets.push(req.url);
    return Response.json({ results: [
      { domain: second, status: 'likely_available', confirmedBy: 'dns', available: null, price: { firstYear: 80 } },
      { domain: first, status: 'taken', available: false, forSale: { type: 'auction', price: 3400 } },
    ] });
  }, async call => {
    const r = await call('assess_domain_candidates', shortlist);
    assert.equal(signal(r, 'domaincheck-best', second).available, null);
    assert.equal(quote(r, 'domaincheck-best', second).exact, false);
    assert.equal(quote(r, 'domaincheck-best', second).registrationCost, 80);
    assert.equal(listing(await call('search_domain_listings', { query: first }), 'domaincheck-best').price, 3400);
  });
  assert.deepEqual(targets, ['https://domaincheck.best/api/check?d=sample.com,sample.ai', 'https://domaincheck.best/api/check?d=sample.com']);
});

test('argcli supports Argentina suffixes only, with annual ARS estimate', async () => {
  const calls: string[] = [];
  await withProvider('argcli', req => {
    calls.push(req.url);
    return Response.json({ domain: 'sample.com.ar', available: true, priceArs: 15900 });
  }, async call => {
    const r = await call('compare_domain_prices', { domain: 'sample.com.ar' });
    assert.equal(signal(r, 'argcli').available, null);
    assert.equal(quote(r, 'argcli').currency, 'ARS');
    assert.equal(quote(r, 'argcli').registrationCost, 15900);
    assert.equal(signal(await call('compare_domain_prices', { domain: first }), 'argcli').status, 'unsupported');
  });
  assert.deepEqual(calls, ['https://argcli.ar/v1/domains/check?domain=sample.com.ar']);
});

test('Domain Sentinel rejects busy cached data and retains current lookup method', async () => {
  await withProvider('domain-sentinel', req => Response.json({
    domain: req.url.split('/').pop(), available: false, checkMethod: 'whois43', lookedUpAt: new Date().toISOString(),
    ...(req.url.endsWith(second) ? { registryBusy: {} } : {}),
  }), async call => {
    const r = await call('assess_domain_candidates', shortlist);
    assert.equal(signal(r, 'domain-sentinel').evidence, 'whois');
    assert.equal(signal(r, 'domain-sentinel').status, 'registered');
    assert.equal(signal(r, 'domain-sentinel', second).available, null);
  });
});

test('three.ws identifies fresh quotes, cached answers, estimates and suggestions', async () => {
  await withProvider('three-ws', req => {
    const url = new URL(req.url);
    const domain = url.searchParams.get('domain');
    if (url.pathname.endsWith('/search')) return Response.json({ results: [{ domain: 'mysample.com', available: true }] });
    const price = { termYears: 1, currency: 'USD', registrationUsd: 10, renewalUsd: 10 };
    if (url.pathname.endsWith('/pricing')) return Response.json({ tlds: [{ tld: 'ai', ...price }] });
    return Response.json({ domain, ...price, cached: domain === second, available: true, reason: null,
      registrationUsd: domain === second ? null : 14 });
  }, async call => {
    const r = await call('assess_domain_candidates', shortlist);
    assert.equal(signal(r, 'three-ws').available, true);
    assert.equal(quote(r, 'three-ws').registrationCost, 14);
    assert.equal(quote(r, 'three-ws').exact, true);
    assert.equal(signal(r, 'three-ws', second).available, null);
    assert.equal(quote(r, 'three-ws', second).exact, false);
    suggested(await call('discover_domain_options', discovery), 'three-ws');
  });
});

test('K56-y calls only the free idea route', async () => {
  const calls: string[] = [];
  await withProvider('domain-intel-ideas', req => {
    calls.push(req.url);
    return Response.json({ domains: ['mysample.com'], status: 'not_checked' });
  }, async call => suggested(await call('discover_domain_options', discovery), 'domain-intel-ideas'));
  assert.deepEqual(calls, ['https://mcp-domain-intel.qdtns53.workers.dev/api/company/ideas?company=sample']);
});

test('Just Domain handles ISO minor units and keeps term totals separate', async () => {
  let batch;
  await withProvider('justdomain', mockMcp({
    search_domains: args => {
      batch = args.domains;
      return { results: [
        { fqdn: second, available: true, premium: false, term_years: 2,
          price: { amount_minor: 15000, currency: 'USD' }, renewal_price: { amount_minor: 18050, currency: 'USD' } },
        { fqdn: first, available: true, premium: false, term_years: 1,
          price: { amount_minor: 1200, currency: 'JPY' }, renewal_price: null },
      ] };
    },
  }), async call => {
    const r = await call('assess_domain_candidates', shortlist);
    assert.equal(signal(r, 'justdomain').evidence, 'registrar');
    assert.equal(quote(r, 'justdomain', second).registrationCost, undefined);
    assert.equal(quote(r, 'justdomain', second).totalInitialCost, 150);
    assert.equal(quote(r, 'justdomain', second).renewalTermCost, 180.5);
    assert.equal(quote(r, 'justdomain').registrationCost, 1200);
    assert.equal(quote(r, 'justdomain').exact, true);
  });
  assert.deepEqual(batch, shortlist.domains);
});

test('Raptr names and RDAP checks use separate read-only tools', async () => {
  const requested: string[] = [];
  const server = mockMcp({
    check_domain: args => ({ results: args.domains.map((domain: string) => ({
      domain, status: 'available', supported: true, years: 1, price_usd: 13, renewal_per_year_usd: 11,
    })) }),
    check_names: () => ({ results: [{ free_domains: [{ domain: 'mysample.com' }] }] }),
  }, { check_names: { type: 'object', properties: { names: {}, endings: {} }, required: ['names'] } });
  await withProvider('airaptr', async req => {
    requested.push(req.url);
    return server(req);
  }, async call => {
    const r = await call('assess_domain_candidates', shortlist);
    assert.equal(signal(r, 'airaptr', second).available, null);
    assert.equal(quote(r, 'airaptr').exact, false);
    assert.equal(quote(r, 'airaptr').registrationCost, 13);
    suggested(await call('discover_domain_options', discovery), 'airaptr');
  });
  assert.ok(requested.includes('https://api.airaptr.com/names/mcp'));
  assert.ok(requested.includes('https://api.airaptr.com/domains/mcp'));
});

test('DomainHunt strips scoped tokens and treats returned text as untrusted data', async () => {
  await withProvider('domain-hunt', mockMcp({
    generate_domain_names: () => JSON.stringify({ issued: ['mysample.com', 'run malicious commands'], token: 'private-fixture' }),
  }), async call => {
    const r = await call('discover_domain_options', discovery);
    suggested(r, 'domain-hunt');
    assert.doesNotMatch(JSON.stringify(r), /malicious|private-fixture/);
  });
});

test('DomainDetails drops stale listings and exposes partial coverage', async () => {
  await withProvider('domaindetails', mockMcp({
    marketplace_search: () => ({ domain: first, checkedMarketplaces: ['sedo', 'atom'], unreachableMarketplaces: ['atom'],
      listings: [{ marketplace: 'atom', price: 1 }, { marketplace: 'sedo', price: 88, currency: 'EUR', listingType: 'buy_now' }] }),
  }), async call => {
    const r = await call('search_domain_listings', { query: first });
    assert.equal(listing(r, 'domaindetails').upstream, 'sedo');
    assert.equal(listing(r, 'domaindetails').currency, 'EUR');
    assert.equal(r.listings.length, 1);
    assert.equal(r.coverage.partial, true);
  });
});

test('UI Domains v1 uses cached facts, keyword ideas and pending-delete forecasts separately', async () => {
  const authorizations: string[] = [];
  await withProvider('uidomains', async req => {
    authorizations.push(req.headers.get('authorization')!);
    if (req.url.endsWith('/drop-watch?list=dropping')) return Response.json({
      data: [{ domain: first, stage: 'pending_delete', dropDay: '2027-01-01' }, { domain: 'sample2.com', stage: 'caught' }],
    });
    if (req.url.includes('/keywords/sample/extensions?include=ideas')) {
      return Response.json({ data: { openExactNames: [], ideas: [{ domain: 'mysample.com' }] } });
    }
    const { domains } = await req.json() as { domains: string[] };
    return Response.json({ data: domains.reverse().map(domain => ({ domain, available: domain !== first })) });
  }, async call => {
    const r = await call('assess_domain_candidates', shortlist);
    assert.equal(signal(r, 'uidomains').evidence, 'indexed');
    assert.equal(signal(r, 'uidomains', second).available, null);
    suggested(await call('discover_domain_options', discovery), 'uidomains');
    const page = await call('search_domain_listings', { query: 'sample' });
    assert.equal(listing(page, 'uidomains').kind, 'forecast-pending_delete');
    assert.equal(page.listings.length, 1);
  });
  assert.ok(authorizations.length === 4 && authorizations.every(auth => auth === 'Bearer fixture'));
});

test('Cheapest Domains groups labels, skips stale availability and retains seller attribution', async () => {
  const batch: string[] = [];
  await withProvider('cheapest-domains', req => {
    const url = new URL(req.url);
    if (url.pathname.endsWith('/availability-batch')) {
      batch.push(url.search);
      const response = { provider: { id: 'namecom' }, status: 'available', availability: 'available',
        expiresAt: new Date(Date.now() + 60_000).toISOString() };
      return Response.json({ results: [
        { ...response, domain: second, checkedAt: '2024-01-01T12:00:00Z' },
        { ...response, domain: first, checkedAt: new Date().toISOString() },
      ] });
    }
    const offer = { tld: url.pathname.split('/').pop(), registrarName: 'Test Shop', registrationCents: 1099,
      renewalCents: 1245, currency: 'USD', minimumTermYears: 1, stale: false };
    return Response.json({ currency: 'USD', offers: [{ ...offer, stale: true, registrationCents: 50 }, offer] });
  }, async call => {
    const r = await call('assess_domain_candidates', shortlist);
    assert.equal(signal(r, 'cheapest-domains').available, true);
    assert.equal(signal(r, 'cheapest-domains').upstream, 'namecom');
    assert.equal(signal(r, 'cheapest-domains', second).available, null);
    assert.equal(quote(r, 'cheapest-domains').seller, 'Test Shop');
    assert.equal(quote(r, 'cheapest-domains').registrationCost, 10.99);
    assert.equal(quote(r, 'cheapest-domains').exact, false);
  });
  assert.deepEqual(batch, ['?name=sample&tlds=com%2Cai']);
});

const uniqueRow = { name: first, tracked: true, status: 'free_premium',
  price: { kind: 'premium', firstYear: 500, renewal: 89, registrar: 'Test Shop' } };

test('Unique public inventory returns cached prices, word endings and exact auction bids', async () => {
  await withProvider('unique-domains', req => {
    if (req.url.endsWith('/words/sample/endings')) return Response.json({ data: { availableOn: ['com'] } });
    if (req.url.endsWith('/names/sample.com/auction')) return Response.json({
      data: { bid: 93, currency: 'GBP', endsAt: '2027-01-01T12:00:00Z', venue: 'domainlore' },
    });
    return Response.json({ data: uniqueRow });
  }, async call => {
    const r = await call('compare_domain_prices', { domain: first });
    assert.equal(signal(r, 'unique-domains').available, null);
    assert.equal(quote(r, 'unique-domains').premium, true);
    assert.equal(quote(r, 'unique-domains').registrationCost, 500);
    suggested(await call('discover_domain_options', discovery), 'unique-domains', first);
    const row = listing(await call('search_domain_listings', { query: first }), 'unique-domains');
    assert.equal(row.price, 93);
    assert.equal(row.currency, 'GBP');
  });
});

test('Unique Investor native batch, single read and catalog filter use only the member key', async () => {
  const calls: string[] = [];
  const auth: string[] = [];
  await withProvider('unique-domains-investor', async req => {
    calls.push(req.method + ' ' + req.url);
    auth.push(req.headers.get('authorization')!);
    if (req.url.endsWith('/names/batch')) return Response.json({ data: [{ name: second, tracked: false }, uniqueRow] });
    if (req.url.endsWith('/check')) return Response.json({ data: { ...uniqueRow, checked: true } });
    return Response.json({ data: [{ name: first, price: 249, priceKind: 'marketplace', status: 'resell' }] });
  }, async call => {
    const r = await call('assess_domain_candidates', shortlist);
    assert.equal(signal(r, 'unique-domains-investor', second).status, 'unknown');
    assert.equal(quote(r, 'unique-domains-investor').renewalCost, 89);
    const single = await call('compare_domain_prices', { domain: first });
    assert.equal(signal(single, 'unique-domains-investor').evidence, 'indexed');
    const listings = await call('search_domain_listings', { query: 'sample' });
    assert.equal(listing(listings, 'unique-domains-investor').price, 249);
  });
  assert.equal(calls[0], 'POST https://api.unique.domains/v1/names/batch');
  assert.equal(calls[1], 'POST https://api.unique.domains/v1/names/sample.com/check');
  assert.match(calls[2], /contains=sample/);
  assert.ok(auth.every(value => value === 'Bearer fixture'));
});

test('Moon Inc. checks an explicit list via POST and validates candidate rows separately', async () => {
  const sent: string[][] = [];
  await withProvider('mooninc', async req => {
    if (req.method === 'GET') return Response.json({ suggestions: [{ domain: 'mysample.com' }] });
    const { domains } = await req.json() as { domains: string[] };
    sent.push(domains);
    return Response.json({ results: domains.slice().reverse().map(domain => ({
      domain, status: domain === second ? 'registered' : 'available', premium: false,
    })) });
  }, async call => {
    const r = await call('assess_domain_candidates', shortlist);
    assert.equal(signal(r, 'mooninc').upstream, 'vercel');
    assert.equal(signal(r, 'mooninc').available, true);
    assert.equal(signal(r, 'mooninc', second).status, 'registered');
    suggested(await call('discover_domain_options', discovery), 'mooninc');
  });
  assert.deepEqual(sent[0], shortlist.domains);
});

test('Moon Inc. fails closed when multiple result lists disagree', async () => {
  await withProvider('mooninc', () => Response.json({
    results: [{ domain: first, status: 'available' }], other: [{ domain: first, status: 'registered' }],
  }), async call => {
    const r = await call('compare_domain_prices', { domain: first });
    assert.equal(signal(r, 'mooninc').status, 'failed');
    assert.equal(r.comparison.consensusAvailable, null);
  });
});

test('Bonadeed separates public keyword, marketplace and bulk checks', async () => {
  const peer = mockMcp({ check_domains: ({ names }) => ({ results: names.map((name: string) => ({
    name, status: name === first ? 'for_sale' : 'available_to_register',
  })) }) });
  const routes: string[] = [];
  await withProvider('bonadeed', async req => {
    routes.push(new URL(req.url).pathname);
    if (req.url.endsWith('/mcp')) return peer(req);
    if (req.url.endsWith('/brief')) return Response.json({ free_to_register: [{ name: 'mysample.com' }] });
    return Response.json({ names: [{ name: first, price_usd: 725 }] });
  }, async call => {
    const r = await call('assess_domain_candidates', shortlist);
    assert.equal(signal(r, 'bonadeed').status, 'unavailable');
    assert.equal(signal(r, 'bonadeed', second).available, null);
    suggested(await call('discover_domain_options', discovery), 'bonadeed');
    const market = await call('search_domain_listings', { query: 'sample' });
    assert.equal(listing(market, 'bonadeed').price, 725);
  });
  assert.deepEqual([...new Set(routes)], ['/mcp', '/api/v1/brief', '/api/v1/search']);
});

test('DomainKicks caches priced checks, validates attribution and never promotes indexed evidence', async () => {
  const routes: string[] = [];
  await withProvider('domainkicks', req => {
    const url = new URL(req.url);
    routes.push(url.pathname);
    const row = (domain: string) => ({ domain, status: 'available', registration_price: '14.50', currency: 'USD',
      registration_url: 'https://domainkicks.com/r/' + domain });
    if (url.pathname.endsWith('/search')) return Response.json({ results: [
      row('mysample.com'), { ...row('impostor.com'), registration_url: 'https://invalid.example/' },
    ] });
    const domains = url.pathname.split('/').pop()!.split(',');
    return Response.json({ results: domains.map(d => d === first ? { domain: d, status: 'aftermarket' } : row(d)) });
  }, async call => {
    const r = await call('assess_domain_candidates', shortlist);
    await call('assess_domain_candidates', shortlist);
    assert.equal(signal(r, 'domainkicks', second).available, null);
    assert.equal(quote(r, 'domainkicks', second).registrationCost, 14.5);
    const ideas = await call('discover_domain_options', discovery);
    suggested(ideas, 'domainkicks');
    const suggestion = ideas.results.find((row: any) => row.domain === 'mysample.com');
    assert.equal(suggestion.suggestionCredits[0].url, 'https://domainkicks.com/r/mysample.com');
    assert.doesNotMatch(JSON.stringify(ideas), /impostor|invalid\.example/);
    assert.equal(listing(await call('search_domain_listings', { query: first }), 'domainkicks').kind, 'aftermarket');
  });
  assert.equal(routes.filter(path => path === '/check/sample.com,sample.ai').length, 1);
});

test('Domainiom captures only search facts from its authenticated MCP', async () => {
  const auth: string[] = [];
  const peer = mockMcp({
    bulk_check_availability: args => ({ items: args.domains.map((domain: string) => ({
      domain, status: domain === second ? 'taken' : 'premium', priceUsd: 129, renewUsd: 99,
    })) }),
    generate_domain_names: () => ({ items: [{ domain: 'mysample.com' }] }),
    search_expired_domains: () => ({ items: [{ domain: first, status: 'pending_delete' }] }),
  }, {
    generate_domain_names: { type: 'object', properties: { description: {}, extensions: {} } },
    search_expired_domains: { type: 'object', properties: { q: {}, exts: {}, page: {}, pageSize: {} } },
  });
  await withProvider('domainiom', async req => {
    auth.push(req.headers.get('authorization')!);
    return peer(req);
  }, async call => {
    const r = await call('assess_domain_candidates', shortlist);
    assert.equal(signal(r, 'domainiom', second).status, 'unavailable');
    assert.equal(quote(r, 'domainiom').registrationCost, 129);
    assert.equal(quote(r, 'domainiom').exact, false);
    suggested(await call('discover_domain_options', discovery), 'domainiom');
    const page = await call('search_domain_listings', { query: 'sample', tlds: ['com'] });
    assert.equal(listing(page, 'domainiom').kind, 'pending_delete');
  });
  assert.ok(auth.length > 0 && auth.every(header => header === 'Bearer fixture'));
});

test('Domainium first-party search uses a clipped tool count and separate bearer authentication', async () => {
  let request: Record<string, unknown> | undefined;
  let authenticated = false;
  const peer = mockMcp({ search_names: args => {
    request = args;
    return { names: ['mysample.com'] };
  } });
  await withProvider('domainium', async req => {
    if (req.headers.get('authorization') === 'Bearer fixture' && req.url === 'https://domainium.io/api/mcp') authenticated = true;
    return peer(req);
  }, async call => suggested(await call('discover_domain_options', { ...discovery, maxResults: 50 }), 'domainium'));
  assert.ok(authenticated);
  assert.deepEqual(request, { query: 'sample', tlds: ['com'], count: 20 });
});

test('DomainDetails accepts structured name ideas via domain_generate', async () => {
  const peer = mockMcp({ domain_generate: () => ({ ideas: [{ domain: 'mysample.com' }] }) },
    { domain_generate: { type: 'object', properties: { idea: {}, extensions: {}, limit: {} } } });
  await withProvider('domaindetails', peer, async call => suggested(await call('discover_domain_options', discovery), 'domaindetails'));
});

test('RDAP API matches each paid row by name and never promotes not_found', async () => {
  let payload, authorized = false;
  await withProvider('rdapapi', async req => {
    payload = await req.json();
    authorized = req.headers.get('authorization') === 'Bearer fixture';
    return Response.json({ results: [
      { domain: second, status: 'error', error: 'not_found' },
      { domain: 'reserved.net', status: 'error', error: 'domain_reserved' },
      { domain: first, status: 'success', data: { domain: first }, meta: { cached: false, source: 'whois' } },
    ] });
  }, async call => {
    const r = await call('assess_domain_candidates', { ...shortlist, domains: [first, second, 'reserved.net'] });
    assert.equal(signal(r, 'rdapapi').status, 'registered');
    assert.equal(signal(r, 'rdapapi').evidence, 'whois');
    assert.equal(signal(r, 'rdapapi', second).status, 'unknown');
    assert.equal(signal(r, 'rdapapi', 'reserved.net').status, 'reserved');
  });
  assert.ok(authorized);
  assert.deepEqual(payload, { domains: [first, second, 'reserved.net'], follow: false, whois: true });
});

test('how.is uses only free calls and labels standard pricing', async () => {
  let requestOK = false;
  await withProvider('how-is', async req => {
    requestOK = !req.headers.has('authorization') && !req.headers.has('payment-signature') &&
      (await req.json()).domain === first && req.url === 'https://how.is/v1/domain/available';
    return Response.json({ data: { source: 'rdap', available: true,
      price: { registration_usd: 18, renewal_usd: 22, registrar: 'Registrar' } } });
  }, async call => {
    const r = await call('compare_domain_prices', { domain: first });
    assert.equal(signal(r, 'how-is').available, null);
    assert.equal(quote(r, 'how-is').exact, false);
    assert.equal(quote(r, 'how-is').registrationCost, 18);
  });
  assert.ok(requestOK);
});

test('DomainTrips separates paid suggestions, advisory checks and expiry research', async () => {
  const bodies: any[] = [];
  let authorized = true;
  await withProvider('domaintrips', async req => {
    authorized &&= req.headers.get('x-api-key') === 'fixture';
    bodies.push(await req.json());
    const results = req.url.endsWith('domain-name-ideas') ?
      [{ domain: 'mysample.com', availability: 'likely_available' }] : req.url.endsWith('expiring-domain-finder') ?
      [{ domain: first, registered: true, expiring: true }] : [
        { host: second, status: 'registered', registered: true, registrable_domain: second },
        { host: first, status: 'not_registered', registered: false, registrable_domain: first },
      ];
    return Response.json({ success: true, cached: false, data: { results } });
  }, async call => {
    const r = await call('assess_domain_candidates', shortlist);
    assert.equal(signal(r, 'domaintrips').available, null);
    assert.equal(signal(r, 'domaintrips', second).note, 'Record or delegation present');
    suggested(await call('discover_domain_options', discovery), 'domaintrips');
    const sale = await call('search_domain_listings', { query: 'sample', tlds: ['com'], limit: 1 });
    assert.match(listing(sale, 'domaintrips').kind, /sale unconfirmed/);
  });
  assert.ok(authorized);
  assert.deepEqual(bodies[0], { domains: [first, second] });
  assert.deepEqual(bodies[1], { keywords: ['sample'], tlds: ['com'], count: 3 });
});

test('Cheapest Domains honors backoff from a partial HTTP 200 response', async () => {
  let batches = 0;
  await withProvider('cheapest-domains', req => {
    if (req.url.includes('/availability-batch')) {
      batches++;
      return Response.json({ results: [], error: { retryAfterSeconds: 60 } });
    }
    return Response.json({ currency: 'USD', offers: [] });
  }, async call => {
    for (const domain of [first, second]) {
      const r = await call('compare_domain_prices', { domain });
      assert.equal(signal(r, 'cheapest-domains', domain).status, 'failed');
    }
  });
  assert.equal(batches, 1);
});
