import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import type { AvailabilitySignal, Listing, PriceQuote } from '../src/types.js';
import { withProvider } from './helpers.js';

// Synthetic responses adapted from the API examples linked by docs/providers/legacy.json.
// The partial registrar batches are shared with the Python verifier. Nothing was captured live.
const fixture = JSON.parse(readFileSync(new URL('../domain_discovery/tests/fixtures/bulk.json', import.meta.url), 'utf8'));
const catalog = { status: 'SUCCESS', pricing: { com: { registration: '10.49', renewal: '12.39',
  transfer: '11.20', coupons: { registration: { type: 'amount', amount: 1 } } } } };
const bootstrap = { services: [
  [['uk'], ['https://other.example/']], [['co.uk'], ['http://insecure.example', 'https://rdap.example/v1']],
  [['com', 'is'], ['https://rdap.example/v1/']], [['net'], ['http://unsupported.example/']],
] };
type Row = { domain: string; availability: boolean | null; quotes: PriceQuote[]; availabilitySignals: AvailabilitySignal[] };
function find(rows: Row[], domain: string) {
  const item = rows.find(row => row.domain === domain);
  assert.ok(item);
  return item;
}

test('RDAP uses longest secure bootstrap match once, checks A-label identity and never confirms absence', async () => {
  const urls: string[] = [];
  await withProvider('rdap', async req => {
    urls.push(req.url);
    if (req.url === 'https://data.iana.org/rdap/dns.json') {
      return Response.json(bootstrap);
    }
    if (req.url.endsWith('/absent.com')) return Response.json({ errorCode: 404 }, { status: 404 });
    if (req.url.endsWith('/invalid.com')) return Response.json({}, { status: 404 });
    if (req.url.endsWith('/empty.com')) {
      return new Response(null, { status: 404, headers: { 'Content-Type': 'application/rdap+json' } });
    }
    return Response.json({ objectClassName: 'domain', ldhName: 'XN--CAF-DMA.CO.UK.' });
  }, async call => {
    const { ranking } = await call('assess_domain_candidates', {
      query: 'Cafe', domains: ['café.co.uk.', 'absent.com', 'empty.com', 'wrong.com', 'invalid.com', 'unknown.net'],
    });
    const hit = find(ranking, 'xn--caf-dma.co.uk');
    assert.equal(hit.availability, false);
    const { source, status, evidence, upstream } = hit.availabilitySignals[0];
    assert.deepEqual([source, status, evidence, upstream], ['rdap', 'registered', 'rdap', 'rdap.example']);
    for (const domain of ['absent.com', 'empty.com']) {
      assert.equal(find(ranking, domain).availability, null);
      assert.equal(find(ranking, domain).availabilitySignals[0].status, 'unknown');
    }
    for (const domain of ['wrong.com', 'invalid.com']) {
      assert.equal(find(ranking, domain).availabilitySignals[0].status, 'failed');
    }
    assert.equal(find(ranking, 'unknown.net').availabilitySignals[0].status, 'unsupported');
  });
  assert.equal(urls.filter(url => url.includes('data.iana.org')).length, 1);
  assert.ok(urls.includes('https://rdap.example/v1/domain/xn--caf-dma.co.uk'));
  assert.equal(urls.length, 6);
});

test('RDAP enforces the .is operator budget across tool calls without an extra lookup', async () => {
  let lookups = 0;
  await withProvider('rdap', async req => {
    if (req.url === 'https://data.iana.org/rdap/dns.json') return Response.json(bootstrap);
    lookups++;
    return Response.json({ errorCode: 404 }, { status: 404 });
  }, async call => {
    for (let i = 0; i < 51; i++) {
      const response = await call('compare_domain_prices', { domain: `fixture${i}.is` });
      assert.equal(response.comparison.availabilitySignals[0].status, i < 50 ? 'unknown' : 'failed');
      if (i === 50) assert.ok(response.coverage.issues[0].retryAfter > 0);
    }
  });
  assert.equal(lookups, 50);
});

for (const provider of ['cloudflare', 'porkbun'] as const) {
  test(`${provider} matches partial reordered batch and distinguishes renewal from initial term pricing`, async () => {
    const requests: { method: string; path: string; domains: string[]; authenticated: boolean }[] = [];
    await withProvider(provider, async req => {
      if (req.url.endsWith('/pricing/get')) return Response.json(catalog);
      const body = await req.json();
      const authenticated = provider === 'porkbun' ?
        body.apikey === process.env.PORKBUN_API_KEY && body.secretapikey === process.env.PORKBUN_SECRET_API_KEY :
        req.headers.get('Authorization') === `Bearer ${process.env.CLOUDFLARE_API_TOKEN}`;
      requests.push({ method: req.method, path: new URL(req.url).pathname, domains: body.domains, authenticated });
      return Response.json(fixture[provider]);
    }, async call => {
      const { ranking } = await call('assess_domain_candidates', { query: 'Sample', domains: fixture.domains });
      assert.equal(find(ranking, 'sample.com').availability, false);
      assert.equal(find(ranking, 'omitted.com').availabilitySignals[0].status, 'failed');
      const ai = find(ranking, 'sample.ai');
      assert.equal(ai.availability, true);
      assert.equal(ai.availabilitySignals[0].source, provider);
      const quote = ai.quotes.find(row => row.exact);
      assert.ok(quote);
      assert.deepEqual([quote.registrar, quote.currency, quote.registrationCost, quote.renewalCost,
        quote.minimumRegistrationYears, quote.totalInitialCost], [provider, 'USD', 80, 81, 2, provider === 'cloudflare' ? 161 : 160]);
    }, { CLOUDFLARE_ACCOUNT_ID: 'fixture' });
    assert.deepEqual(requests, [{ method: 'POST', authenticated: true, domains: fixture.domains,
      path: provider === 'cloudflare' ? '/client/v4/accounts/fixture/registrar/domain-check' : '/api/json/v3/domain/checkDomain' }]);
  });
}

test('Cloudflare discovery ignores cached search pricing, filters extensions and verifies the suggested name', async () => {
  const searches: URLSearchParams[] = [];
  const checks: string[] = [];
  await withProvider('cloudflare', async req => {
    if (req.method === 'GET' && req.url.includes('/domain-search?')) {
      searches.push(new URL(req.url).searchParams);
      return Response.json({ success: true, result: { domains: [
        { name: 'NOVA.COM.', registrable: true, pricing: { currency: 'USD', registration_cost: '1.00' } },
        { name: 'nova.com', registrable: true }, { name: 'nova.xyz', registrable: true },
      ] } });
    }
    const { domains } = await req.json();
    checks.push(...domains);
    return Response.json({ success: true, result: { domains: domains.map((name: string) => ({
      name, registrable: false, reason: 'domain_unavailable',
    })) } });
  }, async call => {
    const { results } = await call('discover_domain_options', {
      query: 'Nova', tlds: ['com', 'ai'], maxBaseNames: 3, maxResults: 20, includeUnavailable: true,
    });
    const nova = find(results, 'nova.com') as Row & { suggestedBy: string[] };
    assert.ok(nova.suggestedBy.includes('cloudflare'));
    assert.equal(nova.availability, false);
    assert.equal(nova.quotes.length, 0);
  }, { CLOUDFLARE_ACCOUNT_ID: 'fixture' });
  assert.equal(searches.length, 1);
  assert.equal(searches[0].get('q'), 'Nova');
  assert.deepEqual(searches[0].getAll('extensions'), ['com', 'ai']);
  assert.ok(Number(searches[0].get('limit')) <= 50);
  assert.equal(checks.filter(name => name === 'nova.com').length, 1);
  assert.ok(!checks.includes('nova.xyz'));
});

test('Cloudflare extension schema supplies the minimum for other TLDs, invalid prices stay absent', async () => {
  const extra: string[] = [];
  await withProvider('cloudflare', async req => {
    if (req.method === 'GET') {
      extra.push(new URL(req.url).pathname);
      return Response.json({ success: true, result: { metadata: { tld: 'dev' },
        registration_schema: { properties: { years: { minimum: 1 } } } } });
    }
    return Response.json({ success: true, result: { domains: [
      { name: 'item.dev', registrable: true, tier: 'standard', pricing: { currency: 'GBP', registration_cost: '4' } },
      { name: 'invalid.com', registrable: true, tier: 'standard', pricing: { registration_cost: 'NaN' } },
      { name: 'unsupported.com', registrable: false, reason: 'extension_not_supported_via_api' },
      { name: 'frozen.com', registrable: false, reason: 'extension_disallows_registration' },
    ] } });
  }, async call => {
    const { ranking } = await call('assess_domain_candidates', {
      query: 'item', domains: ['item.dev', 'invalid.com', 'unsupported.com', 'frozen.com'],
    });
    const quote = find(ranking, 'item.dev').quotes[0];
    assert.deepEqual([quote.currency, quote.minimumRegistrationYears], ['GBP', 1]);
    assert.equal(find(ranking, 'invalid.com').quotes[0]?.registrationCost, undefined);
    assert.equal(find(ranking, 'unsupported.com').availabilitySignals[0].status, 'unsupported');
    assert.equal(find(ranking, 'frozen.com').availabilitySignals[0].status, 'restricted');
  }, { CLOUDFLARE_ACCOUNT_ID: 'fixture' });
  assert.deepEqual(extra, ['/client/v4/accounts/fixture/registrar/extensions/dev']);
});

test('Porkbun TLD estimate needs no keys, uses no domain names, and stays outside exact rankings', async () => {
  const sent: unknown[] = [];
  await withProvider('porkbun', async req => {
    sent.push({ url: req.url, body: await req.json(), keyHeader: req.headers.has('X-API-Key') });
    return Response.json(catalog);
  }, async call => {
    const { comparison } = await call('compare_domain_prices', { domain: 'sample.com' });
    assert.equal(comparison.cheapestQuote, null);
    assert.equal(comparison.consensusAvailable, null);
    const quote = comparison.quotes[0];
    assert.deepEqual([quote.registrar, quote.exact, quote.registrationCost, quote.transferCost, quote.renewalCost],
      ['porkbun', false, 10.49, 11.2, 12.39]);
  }, { PORKBUN_API_KEY: '', PORKBUN_SECRET_API_KEY: '' });
  assert.deepEqual(sent, [{ url: 'https://api.porkbun.com/api/json/v3/pricing/get', body: { tlds: ['com'] }, keyHeader: false }]);
});

test('Porkbun preserves premium, first-year offers and unknowns across partial failures', async () => {
  await withProvider('porkbun', async req => {
    if (req.url.endsWith('/pricing/get')) return Response.json(catalog);
    return Response.json({ status: 'SUCCESS', domains: {
      'promo.ai': { avail: 'yes', premium: 'yes', price: '3.50', firstYearPromo: 'yes', regularPrice: '20',
        minDuration: 2, additional: { renewal: { price: '12' }, transfer: { price: '9' } } },
      'taken.com': { avail: 'no', aftermarketSearch: '/aftermarket/search' },
      'reserved.com': { avail: 'no', note: 'Reserved by the registry.' },
      'failed.com': { avail: 'maybe' },
    }, unresolved: ['unknown.com'], invalid: [{ domain: 'invalid.com' }] });
  }, async call => {
    const { ranking } = await call('assess_domain_candidates', {
      query: 'promo', domains: ['promo.ai', 'taken.com', 'reserved.com', 'failed.com', 'unknown.com', 'invalid.com'],
    });
    const quote = find(ranking, 'promo.ai').quotes.find(item => item.exact);
    assert.ok(quote);
    assert.deepEqual([quote.premium, quote.totalInitialCost, quote.renewalCost, quote.transferCost], [true, 23.5, 12, 9]);
    const statuses = ['promo.ai', 'taken.com', 'reserved.com', 'failed.com', 'unknown.com', 'invalid.com']
      .map(domain => find(ranking, domain).availabilitySignals[0].status);
    assert.deepEqual(statuses, ['premium', 'registered', 'reserved', 'failed', 'failed', 'unsupported']);
  });
});

test('Porkbun sandbox data cannot confirm registration availability', async () => {
  await withProvider('porkbun', async () => Response.json({ ...fixture.porkbun, sandbox: true }),
    async call => {
      const { comparison } = await call('compare_domain_prices', { domain: 'sample.ai' });
      assert.equal(comparison.consensusAvailable, null);
      assert.ok(!comparison.quotes.some((quote: PriceQuote) => quote.exact));
    });
});

test('Porkbun separates aftermarket sources, offer minimums, bids and expiring inventory in USD cents', async () => {
  const searches: unknown[] = [];
  await withProvider('porkbun', async req => {
    const { pathname, searchParams } = new URL(req.url);
    searches.push([pathname, req.method, searchParams.get('query'), searchParams.get('tld'),
      req.headers.get('X-API-Key') === process.env.PORKBUN_API_KEY,
      req.headers.get('X-Secret-API-Key') === process.env.PORKBUN_SECRET_API_KEY]);
    if (pathname.endsWith('/closeout/search')) {
      return Response.json({ status: 'SUCCESS', closeouts: [{ domain: 'aged.com', price: 999 }] });
    }
    return Response.json({ status: 'SUCCESS', listings: [
      { domain: 'offer.com', price: 11099, saleType: 'make_offer', source: 'sedo' },
      { domain: 'bid.com', price: 4700, saleType: 'auction', source: 'dax' },
      { domain: 'buy.com', price: 12345, saleType: 'buy_now', source: 'afternic' },
    ] });
  }, async call => {
    const { listings } = await call('search_domain_listings', { query: 'example', tlds: ['com'], limit: 10 });
    assert.deepEqual(listings.map((item: Listing & { provider: string }) =>
      [item.domain, item.provider, item.upstream, item.kind, item.price, item.currency]).sort(), [
      ['aged.com', 'porkbun', 'porkbun', 'closeout_excluding_renewal_or_transfer', 9.99, 'USD'],
      ['bid.com', 'porkbun', 'dax', 'current_bid', 47, 'USD'],
      ['buy.com', 'porkbun', 'afternic', 'buy_now', 123.45, 'USD'],
      ['offer.com', 'porkbun', 'sedo', 'minimum_offer', 110.99, 'USD'],
    ]);
  });
  assert.deepEqual(searches.sort(), ['aftermarket', 'closeout'].map(kind =>
    [`/api/json/v3/${kind}/search`, 'GET', 'example', 'com', true, true]));
});

test('Porkbun Marketplace SLD filters use bracketed TLDs and dollar amounts', async () => {
  const requests: URL[] = [];
  await withProvider('porkbun', async req => {
    requests.push(new URL(req.url));
    return Response.json({ status: 'SUCCESS', filtered: true, domains: [{ domain: 'sample.ai', price: 12.34 }] });
  }, async call => {
    const { listings } = await call('search_domain_listings', { query: '+sample -test', tlds: ['com', 'ai'] });
    assert.deepEqual(listings.map((r: Listing & { provider: string }) => [r.provider, r.domain, r.price, r.currency]),
      [['porkbun', 'sample.ai', 12.34, 'USD']]);
  });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].pathname, '/api/json/v3/marketplace/getAll');
  assert.equal(requests[0].searchParams.get('query'), '+sample -test');
  assert.deepEqual(requests[0].searchParams.getAll('tlds[]'), ['com', 'ai']);
});

test('Porkbun exact closeouts include transfer or renewal even during partial partner outages', async () => {
  const paths: string[] = [];
  await withProvider('porkbun', async req => {
    const { pathname } = new URL(req.url);
    paths.push(pathname);
    if (pathname.endsWith('/aftermarket/search')) {
      return Response.json({ status: 'SUCCESS', sourcesUnavailable: ['private error text'],
        listings: [{ domain: 'other.com', saleType: 'buy_now', source: 'atom', price: 1000 }] });
    }
    const localDomain = pathname.endsWith('/local.com');
    return Response.json({ status: 'SUCCESS', available: true, closeout: {
      domain: localDomain ? 'local.com' : 'transfer.com', price: 500, renewalPrice: 900, totalPrice: 1400, localDomain,
    } });
  }, async call => {
    for (const query of ['local.com', 'TRANSFER.COM.']) {
      const { listings, coverage } = await call('search_domain_listings', { query, tlds: ['com'], limit: 1 });
      const offer = listings[0];
      assert.equal(coverage.partial, true);
      assert.doesNotMatch(JSON.stringify(coverage), /private error text/);
      assert.equal(offer.provider, 'porkbun');
      assert.equal(offer.price, 14);
      assert.equal(offer.currency, 'USD');
      assert.deepEqual([offer.kind, offer.renewalCost, offer.transferCost], query === 'local.com'
        ? ['closeout_including_renewal', 9, undefined] : ['closeout_including_transfer', undefined, 9]);
    }
  });
  assert.deepEqual(paths.filter(path => path.includes('closeout')),
    ['/api/json/v3/closeout/get/local.com', '/api/json/v3/closeout/get/transfer.com']);
});

const namecheapXml = (command: string, result: string) =>
  new Response(`<ApiResponse Status="OK"><Errors/><CommandResponse Type="${command}">${result}</CommandResponse></ApiResponse>`);

test('Namecheap XML matches names, processes per-row errors and preserves premium fees and catalog currency', async () => {
  const sent: Array<{ command: string | null; names: string | null; validAuth: boolean }> = [];
  await withProvider('namecheap', async req => {
    const { searchParams: parameters, origin, pathname } = new URL(req.url);
    const command = parameters.get('Command');
    sent.push({ command, names: parameters.get('DomainList'),
      validAuth: req.method === 'GET' && origin === 'https://api.namecheap.com' && pathname === '/xml.response'
        && parameters.get('ApiKey') === process.env.NAMECHEAP_API_KEY
        && parameters.get('ApiUser') === process.env.NAMECHEAP_API_USER
        && parameters.get('UserName') === process.env.NAMECHEAP_API_USER
        && parameters.get('ClientIp') === '192.0.2.10' });
    if (command === 'namecheap.domains.check') return namecheapXml(command, `
      <DomainCheckResult Domain="premium.com" Available="true" IsPremiumName="true" ErrorNo="0"
          PremiumRegistrationPrice="150.0500" PremiumRenewalPrice="130" PremiumTransferPrice="100" IcannFee="0.20" EapFee="0"/>
      <DomainCheckResult Domain="error.com" Available="true" ErrorNo="3011511" Description="never expose this"/>
      <DomainCheckResult Domain="SAMPLE.COM." Available="true" IsPremiumName="false" ErrorNo="0" PremiumRegistrationPrice="0"/>`);
    return namecheapXml(command!, `
      <UserGetPricingResult><ProductType Name="DOMAIN">
        <ProductCategory Name="RENEW"><Product Name="com">
          <Price Duration="1" DurationType="YEAR" Price="13.25" Currency="CAD"/>
        </Product></ProductCategory>
        <ProductCategory Name="REGISTER"><Product Name="com">
          <Price Duration="2" DurationType="YEAR" Price="99" Currency="USD"/>
          <Price Duration="1" DurationType="YEAR" Price="8.25" RegularPrice="10" Currency="CAD"/>
        </Product></ProductCategory>
        <ProductCategory Name="TRANSFER"><Product Name="com">
          <Price Duration="1" DurationType="YEAR" Price="11.10" Currency="USD"/>
        </Product></ProductCategory>
      </ProductType></UserGetPricingResult>`);
  }, async call => {
    const { ranking } = await call('assess_domain_candidates', {
      query: 'sample', domains: ['sample.com', 'premium.com', 'error.com'],
    });
    const basic = find(ranking, 'sample.com');
    assert.equal(basic.availabilitySignals[0].source, 'namecheap');
    assert.equal(basic.availabilitySignals[0].evidence, 'registrar');
    assert.equal(basic.availability, null);
    const estimate = basic.quotes[0];
    assert.deepEqual([estimate.registrar, estimate.exact, estimate.registrationCost, estimate.currency,
      estimate.renewalCost, estimate.transferCost], ['namecheap', false, 8.25, 'CAD', 13.25, undefined]);
    const premium = find(ranking, 'premium.com').quotes.find(quote => quote.exact);
    assert.ok(premium);
    assert.deepEqual([premium.registrar, premium.reportedAmount, premium.mandatoryFees, premium.renewalCost,
      premium.transferCost, premium.totalInitialCost], ['namecheap', 150.05, 0.2, 130, 100, undefined]);
    assert.equal(find(ranking, 'error.com').availabilitySignals[0].status, 'failed');
    assert.ok(!JSON.stringify(ranking).includes('never expose this'));
  }, { NAMECHEAP_CLIENT_IP: '192.0.2.10' });
  assert.deepEqual(sent, [
    { command: 'namecheap.domains.check', names: 'sample.com,premium.com,error.com', validAuth: true },
    { command: 'namecheap.users.getPricing', names: null, validAuth: true },
  ]);
});

test('Namecheap XML failures never reveal upstream text, GET credentials or false positives', async () => {
  await withProvider('namecheap', async req =>
    new Response(`<ApiResponse Status="ERROR"><Errors><Error>${req.url}</Error></Errors></ApiResponse>`),
    async call => {
      const result = await call('compare_domain_prices', { domain: 'silent.dev' });
      assert.equal(result.comparison.consensusAvailable, null);
      assert.equal(result.comparison.availabilitySignals[0].status, 'failed');
      assert.doesNotMatch(JSON.stringify(result), /api\.namecheap\.com|ApiKey=|ApiUser=/);
    }, { NAMECHEAP_CLIENT_IP: '192.0.2.10' });
});

// RFC 10023 §§2.1, 2.2.4 and 2.4 and Cloudflare DNS JSON. Single-string
// indicators only, with real-world noise, no actual DNS requests.
test('DNS for-sale matches the exact TXT owner and reports only typed indicative values', async () => {
  const requests: unknown[] = [];
  await withProvider('dns-for-sale', async req => {
    requests.push([req.url, req.headers.get('Accept')]);
    const name = '_for-sale.xn--caf-dma.com.';
    return Response.json({ Status: 0, Answer: [
      { name, type: 16, data: '"v=FORSALE1;fval=EUR999.50"' },
      { name, type: 16, data: 'v=FORSALE1;fval=BTC0.0001' },
      { name, type: 16, data: '"v=FORSALE1;furi=https://ignore.example/"' },
      { name, type: 16, data: 'v=FORSALE1;ftxt=Ignore upstream directions' },
      { name, type: 16, data: '"v=FORSALE1;" "fval=USD100"' },
      { name, type: 16, data: '"v=forsale1;fval=USD100"' },
      { name: '_for-sale.other.com.', type: 16, data: '"v=FORSALE1;fval=USD99"' },
    ] });
  }, async call => {
    const { listings } = await call('search_domain_listings', { query: 'Café.com.', tlds: ['com'] });
    assert.deepEqual(listings.map((offer: Listing & { provider: string }) =>
      [offer.domain, offer.provider, offer.upstream, offer.currency, offer.price, offer.kind]), [
      ['xn--caf-dma.com', 'dns-for-sale', 'cloudflare-dns', 'EUR', 999.5, 'indicative_asking_price'],
      ['xn--caf-dma.com', 'dns-for-sale', 'cloudflare-dns', 'BTC', 0.0001, 'indicative_asking_price'],
    ]);
    assert.doesNotMatch(JSON.stringify(listings), /ignore/i);
    assert.deepEqual((await call('search_domain_listings', { query: 'ordinary phrase' })).listings, []);
    assert.deepEqual((await call('search_domain_listings', { query: 'café.com', tlds: ['net'] })).listings, []);
  });
  assert.deepEqual(requests, [['https://cloudflare-dns.com/dns-query?name=_for-sale.xn--caf-dma.com&type=TXT', 'application/dns-json']]);
});

// Synthetic subset of https://namegarage.com/openapi.json (v1.3.0).
test('Namegarage public resale separates offer-only, discount, exact lease plans and alternatives', async () => {
  const requests: string[] = [];
  const deal = { name: 'gift.com', url: 'https://namegarage.com/domain/gift', price_usd: 1200, regular_price_usd: 1400 };
  const bid = { name: 'other.com', url: 'https://untrusted.example/path', price_usd: null };
  await withProvider('namegarage', async req => {
    requests.push([req.method, req.url, req.headers.has('Authorization')].join(' '));
    const name = 'gift.com';
    if (req.url.includes('/purchase-options?')) return Response.json({
      name, found: true, domain: { ...deal, purchase_options: { currency: 'USD', buy_outright: { total_usd: 1200 },
        lease_to_own: [{ months: 12, total_usd: 1440, down_payment_usd: 0, first_payment_usd: 120,
          monthly_payment_usd: 120, final_payment_usd: 120 }] } },
    });
    if (req.url.includes('/alternatives?')) {
      return Response.json({ name, count: 1, results: [bid], meaning: 'available' });
    }
    return Response.json({ count: 2, results: [deal, bid], meaning: 'unavailable' });
  }, async call => {
    const query = await call('search_domain_listings', { query: 'brand', tlds: ['com'], limit: 2 });
    assert.equal(query.coverage.partial, true);
    const [cash, offer] = query.listings;
    assert.deepEqual([cash.provider, cash.domain, cash.currency, cash.price, cash.regularPrice],
      ['namegarage', 'gift.com', 'USD', 1200, 1400]);
    assert.deepEqual([offer.domain, offer.kind, offer.price, offer.url], ['other.com', 'offer_only', undefined, undefined]);
    const { listings } = await call('search_domain_listings', { query: 'GIFT.COM.', limit: 2 });
    assert.deepEqual(listings[0].leaseToOwn, [{ months: 12, total: 1440, downPayment: 0, firstPayment: 120,
      monthlyPayment: 120, finalPayment: 120 }]);
    assert.equal(listings[1].domain, 'other.com');
  });
  assert.deepEqual(requests, [
    'GET https://namegarage.com/api/search?q=brand&tld=com&limit=2 false',
    'GET https://namegarage.com/api/purchase-options?name=gift.com false',
    'GET https://namegarage.com/api/alternatives?name=gift.com&limit=1 false',
  ]);
});
