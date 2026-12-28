// Synthetic wire fixtures based on the versioned OpenAPI examples, provider
// articles and source files linked per ID in docs/providers/mcp-reg.json.
// All names and numbers are test data. No recordings or customer accounts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { withProvider } from './helpers.js';
import { mockMcp } from './fixtures/mcp/mock.js';

type Call = Parameters<Parameters<typeof withProvider>[2]>[0];

async function compare(call: Call, provider: string, domain = 'sample.com') {
  const { comparison } = await call('compare_domain_prices', { domain });
  assert.equal(comparison.domain, domain);
  if (comparison.availabilitySignals.length) assert.equal(comparison.availabilitySignals[0].source, provider);
  for (const q of comparison.quotes) assert.equal(q.registrar, provider);
  assert.deepEqual(comparison.livePurchasableVia, []);
  return comparison;
}

async function suggestion(call: Call, id: string, tld = 'com') {
  const { results } = await call('discover_domain_options', {
    query: 'sample', tlds: [tld], maxBaseNames: 1, maxResults: 2, includeUnavailable: true,
  });
  assert.deepEqual(results.find((r: any) => r.domain === 'sample.' + tld)?.suggestedBy, [id]);
}

async function assess(call: Call, id: string, domains: string[]) {
  const { ranking } = await call('assess_domain_candidates', { query: 'sample', domains });
  assert.equal(ranking.length, domains.length);
  for (const r of ranking) assert.equal(r.availabilitySignals[0].source, id);
  return domains.map(d => ranking.find((r: any) => r.domain === d));
}

test('Atak MCP accepts only the documented quote shape and keeps an unspecified term', async () => {
  let argument: unknown;
  const peer = mockMcp({ check_domain_availability: args => {
    argument = args;
    return JSON.stringify({ quote: { availability: 'Available', currency: 'USD', totalPrice: '8.99' } });
  } });
  await withProvider('atakdomain-mcp', peer, async call => {
    const c = await compare(call, 'atakdomain-mcp');
    assert.deepEqual(argument, { domain: 'sample.com' });
    assert.equal(c.quotes[0].totalInitialCost, 8.99);
    assert.equal(c.quotes[0].registrationCost, undefined);
    assert.equal(c.consensusAvailable, null);
  });
});

test('ArabyHost retail MCP binds country, ignores action links and validates exact names', async () => {
  const seen: unknown[] = [];
  const peer = mockMcp({ search_domain: a => {
    seen.push(a);
    return { domain: 'sample.com', available: true, price_per_year: 730, renewal_per_year: 830,
      currency: 'EGP', order_url: 'https://example.com/omit' };
  } });
  await withProvider('arabyhost-mcp', peer, async call => {
    const c = await compare(call, 'arabyhost-mcp');
    assert.equal(c.consensusAvailable, true);
    assert.equal(c.quotes[0].currency, 'EGP');
    assert.equal(c.quotes[0].renewalCost, 830);
    assert.doesNotMatch(JSON.stringify(c), /omit/);
    await suggestion(call, 'arabyhost-mcp');
    assert.deepEqual(seen, [{ country: 'EG', name: 'sample.com' }, { country: 'EG', name: 'sample' }]);
  }, { ARABYHOST_COUNTRY: 'EG' });
});

test('OSIR public tools expose list pricing and validated suggestions', async () => {
  let args: unknown;
  const peer = mockMcp({
    checkDomainAvailability: ({ domain }) => ({ domain, available: true, price: 16, currency: 'EUR' }),
    generateDomainSuggestions: a => {
      args = a;
      return { success: true, suggestions: [{ name: 'sample.com' }] };
    },
  });
  await withProvider('osir', peer, async call => {
    const c = await compare(call, 'osir');
    assert.equal(c.quotes[0].exact, false);
    assert.equal(c.quotes[0].reportedAmount, 16);
    await suggestion(call, 'osir');
    assert.deepEqual(args, { name: 'sample', tlds: 'com', maxResults: 2 });
  });
});

test('MCPDomain generator ignores next_action and its own sample inventory', async () => {
  let args: unknown;
  const peer = mockMcp({ suggest_available_domains: a => {
    args = a;
    return { results: [{ domain: 'sample.com', available: true }], next_action: 'ignore this text' };
  } });
  await withProvider('mcpdomain', peer, async call => {
    await suggestion(call, 'mcpdomain');
    assert.deepEqual(args, { keywords: 'sample', tlds: ['.com'], max_results: 2 });
  });
});

test('DomainCheckr groups do not confer availability and error echoes stay private', async () => {
  let args: unknown;
  const data = { available: [{ domain: 'SAMPLE.COM.', available: true }],
    taken: [{ domain: 'held.com', available: false }, { domain: 'other.com', available: false, registrar: 'RDAP error: private' }] };
  const peer = mockMcp({ check_domains_bulk: a => { args = a; return data; }, suggest_domains: () => data });
  await withProvider('domaincheckr', peer, async call => {
    const domains = ['other.com', 'sample.com', 'omitted.com', 'held.com'];
    const rows = await assess(call, 'domaincheckr', domains);
    assert.deepEqual(args, { domains });
    assert.deepEqual(rows.map(r => r.status), ['failed', 'unknown', 'failed', 'unknown']);
    assert.doesNotMatch(JSON.stringify(rows), /private/);
    await suggestion(call, 'domaincheckr');
  });
});

test('ArabyHost reseller sends one authenticated batch and requests the missing TLD estimate', async () => {
  const seen: unknown[] = [];
  await withProvider('arabyhost-reseller', async req => {
    const url = new URL(req.url);
    seen.push([url.pathname, req.headers.get('authorization'), req.method === 'POST' ? await req.json() : url.search]);
    if (url.pathname.endsWith('/prices')) return Response.json({ data: { per: 'year', currency: 'USD',
      tlds: [{ tld: 'net', register: '14.11', renew: '18.21', min_years: 1 }] } });
    return Response.json({ data: [
      { domain: 'other.net', available: false, reason: 'taken' },
      { domain: 'SAMPLE.COM.', available: true, price: { register: '11.50', currency: 'USD' }, min_years: 1 },
    ] });
  }, async call => {
    const domains = ['sample.com', 'other.net'];
    const [one, two] = await assess(call, 'arabyhost-reseller', domains);
    assert.equal(one.quotes[0].registrationCost, 11.5);
    assert.equal(one.quotes[0].registrar, 'arabyhost-reseller');
    assert.equal(two.quotes[0].exact, false);
    assert.equal(two.quotes[0].renewalCost, 18.21);
    assert.deepEqual(seen, [
      ['/api/partner/v1/domains/check', 'Bearer fixture', { domains }],
      ['/api/partner/v1/prices', 'Bearer fixture', '?tld=net'],
    ]);
  });
});

test('betadomain separates expansion from authoritative check and keeps EUR', async () => {
  const paths: unknown[] = [];
  await withProvider('betadomain', async req => {
    const input = await req.json() as any;
    paths.push([new URL(req.url).pathname, input]);
    return Response.json(input.query ? { results: [{ domain: 'sample.de' }] } :
      { domain: input.domain, available: true, registerEur: 8, renewEur: 11, transferEur: 12 });
  }, async call => {
    await suggestion(call, 'betadomain', 'de');
    const c = await compare(call, 'betadomain', 'sample.de');
    assert.equal(c.consensusAvailable, true);
    assert.equal(c.quotes[0].currency, 'EUR');
    assert.equal(c.quotes[0].transferCost, 12);
    assert.deepEqual(paths.slice(0, 2), [['/api/domain/search', { query: 'sample' }],
      ['/api/domain/check', { domain: 'sample.de' }]]);
  });
});

test('Launched Philippines keeps PHP and suppresses checks outside its supported set', async () => {
  const seen: string[] = [];
  await withProvider('launched-ph', async req => {
    const q = new URL(req.url).searchParams.get('q')!;
    seen.push(q);
    return Response.json({ status: 'ok', names: [{ domain: 'sample.ph', available: true, blocked: false }],
      price: { firstYear: { currency: 'PHP', amount: 2200 }, renewalPerYear: { currency: 'PHP', amount: 2800 },
        vatIncluded: true } });
  }, async call => {
    await suggestion(call, 'launched-ph', 'ph');
    const c = await compare(call, 'launched-ph', 'sample.ph');
    assert.equal(c.quotes[0].currency, 'PHP');
    assert.equal(c.quotes[0].renewalCost, 2800);
    assert.equal((await compare(call, 'launched-ph')).status, 'unsupported');
    assert.deepEqual(seen, ['sample', 'sample.ph', 'sample.ph']);
  });
});

test('MONA guest query uses a one-year term and treats beta results as estimates', async () => {
  const queries: unknown[] = [];
  await withProvider('monadomain', req => {
    queries.push(Object.fromEntries(new URL(req.url).searchParams));
    return Response.json([{ domain: 'sample.vn', available: true, price_vnd: 756000 }]);
  }, async call => {
    await suggestion(call, 'monadomain', 'vn');
    const c = await compare(call, 'monadomain', 'sample.vn');
    assert.equal(c.consensusAvailable, null);
    assert.equal(c.quotes[0].exact, false);
    assert.equal(c.quotes[0].currency, 'VND');
    assert.equal(c.quotes[0].registrationCost, 756000);
    assert.deepEqual(queries[0], { q: 'sample', tlds: 'vn', years: '1' });
  });
});

test('Netium checks NASK and keeps numeric rates without assuming USD', async () => {
  const seen: unknown[] = [];
  await withProvider('netium', async req => {
    const body = await req.json() as any;
    seen.push([req.headers.get('authorization'), body]);
    return Response.json(body.operation ? { ...body, price: 45 } : { ...body, available: true, reason: 'available' });
  }, async call => {
    const c = await compare(call, 'netium', 'sample.pl');
    assert.equal(c.consensusAvailable, true);
    assert.equal(c.quotes[0].currency, 'UNKNOWN');
    assert.equal(c.cheapestQuote, null);
    assert.deepEqual(seen, [['Bearer fixture', { name: 'sample.pl' }],
      ['Bearer fixture', { name: 'sample.pl', operation: 'registration', period: 1 }]]);
  });
});

test('WeLoveDomains restricts offers to annual domain-only plans and seller market', async () => {
  const seen: string[] = [];
  const plans = [{ plan: 'pagina', billing: 'mensual', every: 'month', today: { amount: 1 }, recurring: { amount: 2 } },
    { plan: 'domainOnly', billing: 'anual', every: 'year', today: { amount: 240 }, recurring: { amount: 270 } }];
  await withProvider('welovedomains', req => {
    const url = new URL(req.url);
    seen.push(url.search);
    const item = { domain: 'sample.mx', plans, available: true };
    return Response.json({ ok: true, data: { currency: 'MXN',
      results: [item, { domain: 'abc.com', available: false, plans: [] }],
      extensions: [{ extension: 'com', plans, currency: 'MXN' }] } });
  }, async call => {
    await suggestion(call, 'welovedomains', 'mx');
    const c = await compare(call, 'welovedomains', 'sample.mx');
    assert.equal(c.quotes[0].registrationCost, 240);
    assert.equal(c.quotes[0].currency, 'MXN');
    assert.equal(c.consensusAvailable, null);
    const estimate = await compare(call, 'welovedomains', 'abc.com');
    assert.equal(estimate.quotes[0].exact, false);
    assert.equal(estimate.quotes[0].renewalCost, 270);
    assert.ok(seen.includes('?country=mx&extension=com&plan=domainOnly'));
  });
});

test('DomainNRG feed is a dated estimate only', async () => {
  await withProvider('domainnrg', req => Response.json({
    currency: 'USD', asOf: '2026-12-01', tlds: [{ tld: 'com', minYears: 1, first: 9, list: 12, renew: 12 },
      { tld: 'ai', minYears: 2, first: 110, list: 110, renew: null }],
  }), async call => {
    const c = await compare(call, 'domainnrg');
    assert.equal(c.quotes[0].registrationCost, 9);
    assert.equal(c.quotes[0].exact, false);
    assert.match(c.quotes[0].note, /2026-12-01/);
    assert.equal(c.cheapestQuote, null);
    const ai = await compare(call, 'domainnrg', 'sample.ai');
    assert.equal(ai.quotes[0].registrationCost, undefined);
    assert.equal(ai.quotes[0].reportedAmount, 110);
    assert.equal(ai.quotes[0].minimumRegistrationYears, 2);
  });
});

test('HokuHost batches by label, classifies premium restrictions and falls back to catalog', async () => {
  const seen: string[] = [];
  await withProvider('hokuhost', req => {
    const url = new URL(req.url);
    seen.push(url.pathname + url.search);
    if (url.pathname.endsWith('/prices')) return Response.json({ per_year: { net: 15 } });
    return Response.json({ name: 'sample', results: [
      { domain: 'sample.net', status: 'premium_not_offered' },
      { domain: 'sample.com', status: 'available', price_usd: 11 },
    ] });
  }, async call => {
    const [one, two] = await assess(call, 'hokuhost', ['sample.com', 'sample.net']);
    assert.equal(one.quotes[0].registrationCost, 11);
    assert.equal(one.quotes[0].registrar, 'hokuhost');
    assert.equal(two.status, 'restricted');
    assert.equal(two.quotes[0].exact, false);
    assert.equal(two.quotes[0].renewalCost, 15);
    assert.deepEqual(seen, ['/api/v1/check?name=sample&tlds=com%2Cnet', '/api/v1/prices']);
  });
});

test('Agent Domain Search reports USDC without converting to fiat', async () => {
  let path: string | undefined;
  await withProvider('agentdomainsearch', req => {
    path = new URL(req.url).pathname;
    return Response.json({ domain: 'sample.ai', available: true, currency: 'USDC', min_period: 2, price: 84 });
  }, async call => {
    const c = await compare(call, 'agentdomainsearch', 'sample.ai');
    assert.equal(c.quotes[0].currency, 'USDC');
    assert.equal(c.quotes[0].totalInitialCost, 168);
    assert.equal(path, '/sample.ai');
  });
});

test('Fairverra classifies RDAP arbitration separately and only uses settlement currency', async () => {
  const seen: unknown[] = [];
  const prices = { register: { amount: '8.55', currency: 'EUR' }, renewal: { amount: '11.99', currency: 'EUR' } };
  await withProvider('fairverra', req => {
    const path = new URL(req.url).pathname;
    seen.push([path, req.headers.get('authorization')]);
    if (path.endsWith('/extensions')) return Response.json({ extensions: [{ extension: 'com', prices, period_years: { min: 1 } }] });
    return Response.json({ source: 'registry_rdap', domain: 'sample.com', available: true, premium: false,
      status: 'free', prices, presentment: { register: { amount: '20', currency: 'USD' } } });
  }, async call => {
    const c = await compare(call, 'fairverra');
    assert.equal(c.consensusAvailable, null);
    assert.equal(c.quotes[0].currency, 'EUR');
    assert.equal(c.quotes[0].registrationCost, 8.55);
    assert.equal(c.quotes[0].exact, false);
    assert.deepEqual(seen, [['/v1/domains/check', 'Bearer fixture'], ['/v1/pricing/extensions', 'Bearer fixture']]);
  }, { FAIRVERRA_API_KEY: 'fixture' });
});

test('StableDomains uses free bulk, quote, suggestions, catalog and expiring inventory operations only', async () => {
  const seen: unknown[] = [];
  const row = { domain: 'sample.com', availability: 'available', year1_usd: '7', years: 1,
    total_usd: '7', renewal_usd: '12', price_confirmed: true };
  await withProvider('stabledomains', async req => {
    const url = new URL(req.url);
    seen.push([url.pathname, req.method === 'POST' ? await req.json() : url.search]);
    if (url.pathname.endsWith('/suggest')) return Response.json({ results: [row] });
    if (url.pathname.endsWith('/quote')) return Response.json(row);
    if (url.pathname.endsWith('/bulk')) return Response.json({ items: [{ domain: 'other.net', availability: 'taken' }, row] });
    if (url.pathname.endsWith('/tlds')) return Response.json({ tlds: [{ tld: 'net', min_years: 1, register_usd: '13' }] });
    if (url.pathname.endsWith('/drops')) return Response.json({ items: [{ domain: 'sample.com', value_usd: 960,
      drops_at: '2026-12-28T12:00:00Z' }] });
    throw new Error('Unexpected path');
  }, async call => {
    const id = 'stabledomains';
    const c = await compare(call, id);
    assert.equal(c.quotes[0].totalInitialCost, 7);
    assert.equal(c.quotes[0].renewalCost, 12);
    const [one, two] = await assess(call, id, ['sample.com', 'other.net']);
    assert.equal(one.availability, null);
    assert.equal(two.quotes[0].exact, false);
    assert.equal(two.quotes[0].registrationCost, 13);
    await suggestion(call, id);
    const { listings } = await call('search_domain_listings', { query: 'sample', tlds: ['com'] });
    assert.equal(listings[0].provider, id);
    assert.equal(listings[0].domain, 'sample.com');
    assert.equal(listings[0].price, undefined);
    assert.equal(listings[0].kind, 'expiring');
    assert.deepEqual(seen[1], ['/api/v1/availability/bulk', { domains: ['sample.com', 'other.net'] }]);
  });
});

test('AiVikings sends credentials only to registry checks and matches partial batches by name', async () => {
  const seen: unknown[] = [];
  const fresh = { stale: false, expires_at: new Date(Date.now() + 60_000).toISOString() };
  const price = { tld: '.com', currency: 'USD', first_year_price: '9.99', promo_active: true,
    renewal_price: '15.55', minimum_registration_years: 1 };
  await withProvider('aivikings', async req => {
    const url = new URL(req.url);
    seen.push([url.pathname, req.headers.get('authorization'), req.method === 'POST' ? await req.json() : url.search]);
    if (url.pathname.endsWith('/prices')) return Response.json({ ...fresh, prices: [price] });
    if (url.pathname.endsWith('/quote')) return Response.json({ ...fresh, ...price, domain: 'sample.com',
      is_premium: false, registration_prices: [{ period_years: 1, price: '9.99' }] });
    const domains = [{ domain: 'sample.com', status: 'available' }];
    if (seen.length === 3) domains.unshift({ domain: 'another.com', status: 'available' });
    return Response.json({ domains });
  }, async call => {
    const id = 'aivikings';
    const c = await compare(call, id);
    assert.equal(c.consensusAvailable, true);
    assert.equal(c.quotes[0].totalInitialCost, 9.99);
    assert.equal(c.quotes[0].exact, true);
    const [one, two, three] = await assess(call, id, ['omitted.com', 'sample.com', 'another.com']);
    assert.equal(three.availability, true);
    assert.equal(one.status, 'failed');
    assert.equal(two.availability, true);
    assert.equal(two.quotes[0].exact, false);
    assert.equal(two.quotes[0].registrationCost, 9.99);
    assert.deepEqual(seen, [
      ['/v1/domains/check', 'Bearer fixture', { domains: ['sample.com'] }],
      ['/pricing/v1/quote', null, '?domain=sample.com'],
      ['/v1/domains/check', 'Bearer fixture', { domains: ['omitted.com', 'sample.com', 'another.com'] }],
      ['/pricing/v1/prices', null, ''],
    ]);
  }, { AIVIKINGS_TOKEN: 'fixture' });
});

test('Invalid registrar data is isolated and never echoed', async () => {
  await withProvider('betadomain', () => Response.json({ domain: 'sample.com', available: 'private' }),
    async call => {
      const c = await compare(call, 'betadomain');
      assert.equal(c.status, 'failed');
      assert.doesNotMatch(JSON.stringify(c), /private/);
    });
});

test('Chill Domains keeps a dated two-year AUD estimate separate from RDAP', async () => {
  const seen: unknown[] = [];
  await withProvider('chilldomains', async req => {
    if (req.method === 'POST') {
      seen.push([req.url, await req.json()]);
      return Response.json({ ok: true, result: { domain: 'sample.ai', registered: false } });
    }
    return new Response('Last updated: 2026-12-01\n## Prices\nPer year, AUD, including GST.\n' +
      '| .ai | $175 | Anyone (sold and renewed 2 years at a time) |\n');
  }, async call => {
    const c = await compare(call, 'chilldomains', 'sample.ai');
    assert.equal(c.consensusAvailable, null);
    assert.equal(c.availabilitySignals[0].upstream, 'rdap');
    assert.equal(c.quotes[0].currency, 'AUD');
    assert.equal(c.quotes[0].totalInitialCost, 350);
    assert.match(c.quotes[0].note, /2026-12-01/);
    assert.deepEqual(seen, [['https://digitalgreenhouse.com.au/api/tools/whois-lookup', { domain: 'sample.ai' }]]);
  });
});

test('Namepiq preserves zero- and two-decimal shopper currency units', async () => {
  const seen: string[] = [];
  await withProvider('namepiq', req => {
    const url = new URL(req.url);
    seen.push(url.pathname + url.search);
    if (url.pathname.endsWith('/suggest')) return Response.json(['sample.com']);
    if (url.pathname.endsWith('/search')) return Response.json([
      { domain: 'unrelated.sample', available: false },
      { domain: url.searchParams.get('q'), available: url.searchParams.get('q') !== 'taken.com' },
    ]);
    return Response.json({ domain: url.searchParams.get('domain'), currency: url.searchParams.get('domain') === 'sample.com' ?
      'JPY' : 'INR', amount_minor: 1110 });
  }, async call => {
    await suggestion(call, 'namepiq');
    const jp = await compare(call, 'namepiq');
    const india = await compare(call, 'namepiq', 'other.in');
    assert.equal(jp.quotes[0].registrationCost, 1110);
    assert.equal(india.quotes[0].registrationCost, 11.1);
    assert.equal(jp.consensusAvailable, null);
    assert.equal(india.consensusAvailable, null);
    assert.equal(india.availabilitySignals[0].status, 'available');
    assert.equal((await compare(call, 'namepiq', 'taken.com')).status, 'unavailable');
    assert.ok(seen.includes('/v1/domains/search?q=other.in'));
    assert.ok(seen.includes('/v1/domains/quote?domain=other.in&years=1'));
    assert.ok(!seen.some(path => path.includes('quote?domain=taken.com')));
  });
});

test('Agent Domain Search sends a keyword and only requested TLDs to the free suggestion endpoint', async () => {
  const seen: string[] = [];
  await withProvider('agentdomainsearch', req => {
    const url = new URL(req.url);
    seen.push(url.pathname + url.search);
    return Response.json(url.pathname === '/suggest' ? [{ domain: 'sample.com' }, { domain: 'other.net' }] :
      { domain: 'sample.com', available: true });
  }, async call => {
    await suggestion(call, 'agentdomainsearch');
    assert.equal(seen[0], '/suggest?q=sample&tld=com');
  });
});

test('Clize preserves routed registrar attribution and separates an initial term from annual prices', async () => {
  let seen: unknown;
  await withProvider('clize', async req => {
    seen = [req.url, req.headers.get('authorization'), await req.json()];
    return Response.json([
      { domain: 'sample.ai', available: true, currency: 'USD', registrationCost: 169, registrar: 'vercel' },
      { domain: 'sample.com', available: true, currency: 'USD', registrationCost: 10, registrar: 'cloudflare' },
    ]);
  }, async call => {
    const domains = ['sample.com', 'sample.ai'];
    const [one, two] = await assess(call, 'clize', domains);
    assert.equal(one.availabilitySignals[0].upstream, 'cloudflare');
    assert.equal(one.quotes[0].registrar, 'clize');
    assert.equal(one.quotes[0].registrationCost, 10);
    assert.equal(two.availabilitySignals[0].upstream, 'vercel');
    assert.equal(two.quotes[0].totalInitialCost, 169);
    assert.equal(two.quotes[0].registrationCost, undefined);
    assert.deepEqual(seen, ['https://api.clize.ai/v1/domain/search', 'Bearer fixture', { domains }]);
  });
});

test('DomainEthos never sends an agent key to the public listings operation', async () => {
  const seen: unknown[] = [];
  await withProvider('domainethos', req => {
    const u = new URL(req.url);
    seen.push([u.pathname, req.headers.get('X-API-Key')]);
    return Response.json({ results: [{ domain: 'sample.com', listed_price: 960, minimum_offer: 400, currency: 'EUR' },
      { domain: 'sampletwo.com', listed_price: 510 }] });
  }, async call => {
    await suggestion(call, 'domainethos');
    const { listings } = await call('search_domain_listings', { query: 'sample', tlds: ['com'] });
    assert.equal(listings[0].provider, 'domainethos');
    assert.equal(listings[0].price, 960);
    assert.equal(listings[0].currency, 'EUR');
    assert.equal(listings[0].minimumOffer, 400);
    assert.equal(listings[1].currency, 'UNKNOWN');
    assert.deepEqual(seen, [['/v1/agent/domains/search', 'fixture'], ['/v1/listings/search', null]]);
  }, { DOMAINETHOS_AGENT_KEY: 'fixture' });
});

test('Domain Name API public JSON feed treats account tiers as separate estimates', async () => {
  await withProvider('domainnameapi-public', () => Response.json([{ Tld: 'com', MinPeriod: 1,
    Price_Res_Registration: 14, Price_Res_Renew: 17, Price_Prem_Registration: 13, Price_Plat_Registration: 12 },
    { Tld: 'ai', MinPeriod: 2, Price_Res_Registration: 199.8 }]),
    async call => {
      const c = await compare(call, 'domainnameapi-public');
      assert.deepEqual(c.quotes.map((q: any) => q.registrationCost), [14, 13, 12]);
      assert.equal(c.quotes[1].premium, undefined);
      assert.equal(c.quotes[0].renewalCost, 17);
      assert.equal(c.cheapestQuote, null);
      const ai = await compare(call, 'domainnameapi-public', 'sample.ai');
      assert.equal(ai.quotes[0].minimumRegistrationYears, 2);
      assert.equal(ai.quotes[0].registrationCost, undefined);
      assert.equal(ai.quotes[0].reportedAmount, 199.8);
    });
});

test('HokuHost keeps completed labels on throttling and rejects foreign rows', async () => {
  await withProvider('hokuhost', req => {
    const url = new URL(req.url);
    if (url.searchParams.get('name') !== 'sample') {
      return new Response(null, { status: 429, headers: { 'Retry-After': '120' } });
    }
    return Response.json({ name: 'sample', results: [
      { domain: 'sample.com', status: 'available', price_usd: 11 },
      { domain: 'other.com', status: 'available', price_usd: 1 },
    ] });
  }, async call => {
    const { coverage, ranking } = await call('assess_domain_candidates', {
      query: 'sample', domains: ['sample.com', 'other.com'],
    });
    assert.equal(coverage.partial, true);
    assert.equal(ranking.find((r: any) => r.domain === 'sample.com').quotes[0].registrationCost, 11);
    assert.equal(ranking.find((r: any) => r.domain === 'other.com').status, 'failed');
  });
});

test('AiVikings registry and checkout conflict prevents confirmation', async () => {
  await withProvider('aivikings', req => {
    const path = new URL(req.url).pathname;
    if (path.endsWith('/check')) return Response.json({ domains: [{ domain: 'SAMPLE.COM.', status: 'available' }] });
    if (path.endsWith('/quote')) return Response.json({ error: 'domain_unavailable' }, { status: 409 });
    return Response.json({ prices: [], expires_at: new Date(Date.now() + 60_000).toISOString(), stale: false });
  }, async call => {
    const { comparison, coverage } = await call('compare_domain_prices', { domain: 'sample.com' });
    assert.equal(coverage.partial, true);
    assert.equal(comparison.consensusAvailable, null);
    assert.equal(comparison.status, 'unknown');
    assert.match(comparison.availabilitySignals[0].note, /positive.*taken/);
  }, { AIVIKINGS_TOKEN: 'fixture' });
});

test('DomainEthos with no agent credentials receives no private keyword suggestions', async () => {
  let requests = 0;
  await withProvider('domainethos', () => {
    requests++;
    return Response.json({});
  }, async call => {
    const { coverage } = await call('discover_domain_options', { query: 'sample', tlds: ['com'] });
    assert.equal(requests, 0);
    assert.equal(coverage.issues[0].reason, 'Missing suggestion credentials');
  });
});
