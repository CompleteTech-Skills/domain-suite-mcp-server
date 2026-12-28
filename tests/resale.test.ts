import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { writeFile, rm, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { withProvider } from './helpers.js';

// Synthetic records modeled on each operation and example in docs/providers/resale.json.
// No provider traffic, credentials or customer bidding history are used by these fixtures.
const listings = 'search_domain_listings';
const sample = { query: 'sample', tlds: ['com'], limit: 5 };
const end = '2030-10-12T13:00:00.000Z';

test('Sedo DomainSearch sends credentials via POST, excludes websites, decodes currency codes and omits unset prices', async () => {
  let request: Request | undefined;
  await withProvider('sedo', req => {
    request = req;
    return new Response(`<SEDOSEARCH ver="1.0">
      <item><domain type="xsd:string">Sample.COM.</domain><type>D</type><price>99.99</price><currency>2</currency></item>
      <item><domain>sampleapp.com</domain><type>D</type><price>0.00</price><currency>1</currency></item>
      <item><domain>sampleweb.com</domain><type>W</type><price>1</price><currency>0</currency></item>
      <item><domain>https://invalid</domain><type>D</type></item>
      </SEDOSEARCH>`);
  }, async call => {
    const res = await call(listings, sample);
    assert.equal(res.listings.length, 2);
    const [a, b] = res.listings;
    assert.deepEqual([a.provider, a.domain, a.price, a.currency], ['sedo', 'sample.com', 99.99, 'GBP']);
    assert.equal(b.price, undefined);
    assert.equal(b.kind, 'unpriced');
    assert.equal(a.available, undefined);
  });
  assert.equal(request?.url, 'https://api.sedo.com/api/v1/DomainSearch');
  assert.equal(request?.method, 'POST');
  const body = new URLSearchParams(await request!.text());
  assert.ok(body.has('partnerid') && body.has('signkey'));
  assert.deepEqual([body.get('keyword'), body.get('tld'), body.get('resultsize')], ['sample', 'com', '5']);
});

test('Sedo faults do not surface upstream messages or XML entities', async () => {
  for (const xml of ['<SEDOFAULT><faultstring>private-secret</faultstring></SEDOFAULT>',
    '<!DOCTYPE root [<!ENTITY x "private-secret">]><SEDOSEARCH>&x;</SEDOSEARCH>']) {
    await withProvider('sedo', () => new Response(xml), async call => {
      const res = await call(listings, sample);
      assert.equal(res.coverage.partial, true);
      assert.equal(res.listings.length, 0);
      assert.ok(!JSON.stringify(res).includes('private-secret'));
    });
  }
});

test('Sedo partner interface returns hash-delimited offers from the same marketplace', async () => {
  let url = '';
  await withProvider('sedo-partner', req => {
    url = req.url;
    return new Response('sample.com#sample.net#');
  }, async call => {
    const { listings: rows } = await call(listings, sample);
    assert.equal(rows.length, 1);
    assert.deepEqual([rows[0].provider, rows[0].upstream, rows[0].domain], ['sedo-partner', 'sedo', 'sample.com']);
  });
  assert.equal(url, 'https://sedo.com/search/keysearch.php4?key=sample');
});

test('GoDaddy Auctions uses read-only listing availability, exact matching and micro-units', async () => {
  let request: Request | undefined;
  await withProvider('godaddy-auctions', req => {
    request = req;
    const listing = { kind: 'FULL', listingType: 'EXPIRY_AUCTIONS', currencyId: 'EUR',
      priceCurrent: 50_000_000, priceRenewal: 11_990_000, priceTransfer: 10_000_000,
      priceNextBid: 55_000_000, auctionEndAt: end, priceProxyBid: 300_000_000 };
    return Response.json({ availabilities: [
      { domainName: 'different.com', status: 'AVAILABLE', listing },
      { domainName: 'sample.org', status: 'UNAVAILABLE' },
      { domainName: 'SAMPLE.COM.', status: 'AVAILABLE', listing },
    ] });
  }, async call => {
    const { listings: rows } = await call(listings, { ...sample, tlds: ['com', 'org'] });
    assert.equal(rows.length, 1);
    const row = rows[0];
    assert.deepEqual([row.domain, row.provider, row.currency, row.price, row.renewalCost, row.transferCost, row.nextBid, row.endsAt],
      ['sample.com', 'godaddy-auctions', 'EUR', 50, 11.99, 10, 55, end]);
    assert.equal(row.priceProxyBid, undefined);
  });
  assert.equal(request?.url, 'https://api.godaddy.com/v1/customers/MY/aftermarket/listings/available?includes=listing');
  assert.equal(request?.method, 'POST');
  assert.match(request!.headers.get('authorization')!, /^sso-key \S+:\S+$/);
  assert.deepEqual(await request!.json(), { domains: ['sample.com', 'sample.org'] });
});

test('GoDaddy flags missing or duplicated names, accepting minimum listing details only for unambiguous matches', async () => {
  const listing = { kind: 'MIN', currencyId: 'USD', priceBuyItNow: 100_000_000 };
  await withProvider('godaddy-auctions', () => Response.json({ availabilities: [
    { domainName: 'sample.net', status: 'UNAVAILABLE' },
    { domainName: 'sample.com', status: 'AVAILABLE', listing },
    { domainName: 'SAMPLE.NET.', status: 'AVAILABLE', listing },
  ] }), async call => {
    const res = await call(listings, { ...sample, tlds: ['com', 'net', 'org'] });
    assert.equal(res.coverage.partial, true);
    assert.deepEqual(res.listings.map((row: any) => [row.provider, row.domain, row.kind, row.price]),
      [['godaddy-auctions', 'sample.com', 'buy now', 100]]);
  });
});

test('DropCatch requests all active auctions, hides private bids and does not infer currency', async () => {
  let request: Request | undefined;
  await withProvider('dropcatch', req => {
    request = req;
    return Response.json({ Items: [{ Name: 'sample.com', EndTime: end, HighBid: 72.25, MinimumNextBid: 75, MaxBid: 300 }] });
  }, async call => {
    const row = (await call(listings, sample)).listings[0];
    assert.deepEqual([row.provider, row.domain, row.price, row.currency, row.endsAt, row.nextBid],
      ['dropcatch', 'sample.com', 72.25, undefined, end, 75]);
    assert.equal(row.MaxBid, undefined);
  });
  const url = new URL(request!.url);
  assert.equal(url.pathname, '/v2/auctions');
  assert.deepEqual(Object.fromEntries(url.searchParams), { searchTerm: 'sample', size: '5', showAllActive: 'true', Tlds: 'com' });
  assert.match(request!.headers.get('Authorization')!, /^Bearer /);
  await withProvider('dropcatch', () => new Response(null, { status: 404 }), async call => {
    const res = await call(listings, sample);
    assert.equal(res.coverage.partial, false);
    assert.equal(res.listings.length, 0);
  });
});

test('Namecheap Market uses its own key, never exposes ended or sold auctions', async () => {
  let request: Request | undefined;
  await withProvider('namecheap-auctions', req => {
    request = req;
    return Response.json({ items: [
      { name: 'sample.com', status: 'active', saleType: 'auction', price: 27, minBid: 29, renewPrice: 13.95, endDate: end },
      { name: 'sampleapp.com', status: 'sold', saleType: 'auction', price: 99 },
    ] });
  }, async call => {
    const { listings: rows } = await call(listings, sample);
    assert.equal(rows.length, 1);
    const row = rows[0];
    assert.deepEqual([row.domain, row.provider, row.currency, row.price, row.nextBid, row.renewalCost],
      ['sample.com', 'namecheap-auctions', 'USD', 27, 29, 13.95]);
  });
  const url = new URL(request!.url);
  assert.equal(url.origin + url.pathname, 'https://aftermarketapi.namecheap.com/client/api/sales');
  assert.equal(url.searchParams.get('keywords'), 'sample');
  assert.match(request!.headers.get('Authorization')!, /^Bearer /);
});

test('Dynadot combines marketplace, open auctions and closeouts and filters the public inventory locally', async () => {
  const sent: Request[] = [];
  await withProvider('dynadot-auctions', req => {
    sent.push(req);
    const data = [
      { listing_item_list: [{ domain: 'sample.com', price: '890.00', is_huge_domains: true }, { domain: 'other.com' }] },
      { auction_detail_info_list: [{ domain_name_utf: 'samplelab.com', current_price: '130', currency: 'gbp', renewal_price: '14' }] },
      { closeout_item_list: [{ domain_name: 'samples.com', current_price: '77', currency: 'CAD', is_active: true }] },
    ][sent.length - 1];
    return Response.json({ data });
  }, async call => {
    const result = await call(listings, sample);
    assert.deepEqual(result.listings.map((r: any) => [r.provider, r.upstream, r.domain, r.price, r.currency]), [
      ['dynadot-auctions', 'hugedomains', 'sample.com', 890, 'USD'],
      ['dynadot-auctions', 'dynadot', 'samplelab.com', 130, 'GBP'],
      ['dynadot-auctions', 'dynadot', 'samples.com', 77, 'CAD'],
    ]);
  });
  assert.deepEqual(sent.map(r => new URL(r.url).pathname), ['listings', 'auctions/open', 'get_expired_closeout_domains']
    .map(path => '/restful/v2/aftermarket/' + path));
  assert.ok(sent.every(req => req.headers.get('authorization')?.startsWith('Bearer ') && req.method === 'GET'));
});

test('Aftermarket.pl separates exact minimum term from catalog tariff and handles reordered and missing rows', async () => {
  const sent: Request[] = [];
  await withProvider('aftermarket-pl', req => {
    sent.push(req);
    const data = req.url.endsWith('/domain/check') ? [
      { name: 'taken.pl', available: false, amount: 0 },
      { name: 'SAMPLE.PL.', available: true, registrationPeriods: '1', currency: 'PLN', amount: 19.99 },
    ] : [{ tld: 'pl', register: 15, currency: 'PLN', registerMinYears: 1, renew: 44, renewMinYears: 1, transfer: 0 }];
    return Response.json({ ok: 1, data });
  }, async call => {
    const { ranking, coverage } = await call('assess_domain_candidates', {
      query: 'sample', domains: ['sample.pl', 'omitted.pl', 'taken.pl'],
    });
    const row = (name: string) => ranking.find((r: any) => r.domain === name);
    assert.equal(coverage.partial, true);
    assert.equal(row('sample.pl').availability, null);
    assert.equal(row('sample.pl').availabilitySignals[0].source, 'aftermarket-pl');
    assert.equal(row('omitted.pl').availabilitySignals[0].status, 'failed');
    const estimate = row('taken.pl').quotes[0];
    const quote = row('sample.pl').quotes[0];
    assert.deepEqual([estimate.registrar, estimate.exact, estimate.registrationCost, estimate.transferCost],
      ['aftermarket-pl', false, 15, 0]);
    assert.deepEqual([quote.registrar, quote.currency, quote.exact, quote.totalInitialCost], ['aftermarket-pl', 'PLN', true, 19.99]);
  });
  assert.equal(sent.length, 2);
  assert.ok(sent.every(r => r.method === 'POST' && r.headers.get('authorization')?.startsWith('Basic ')));
  assert.equal(new URLSearchParams(await sent[0].text()).get('names'), 'sample.pl,omitted.pl,taken.pl');
});

test('Aftermarket.pl searches fixed and expiring offers', async () => {
  const sent: string[] = [];
  await withProvider('aftermarket-pl', req => {
    sent.push(req.url);
    return Response.json({ ok: 1, data: req.url.endsWith('/listing/list')
      ? [{ name: 'sample.pl', price: 200, currency: 'PLN', type: 'listing' }]
      : [{ name: 'samplelab.pl', expiresTime: Date.parse(end) / 1000 }] });
  }, async call => {
    const { listings: rows } = await call(listings, { query: 'sample', tlds: ['pl'] });
    assert.deepEqual(rows.map((r: any) => [r.provider, r.domain, r.price, r.endsAt]), [
      ['aftermarket-pl', 'sample.pl', 200, undefined], ['aftermarket-pl', 'samplelab.pl', undefined, end],
    ]);
  });
  assert.deepEqual(sent, ['https://json.aftermarket.pl/listing/list', 'https://json.aftermarket.pl/buyer/expiring/domain/list']);
});

test('A later listing failure preserves earlier offers and hides the upstream error', async () => {
  await withProvider('aftermarket-pl', req => req.url.endsWith('/listing/list')
    ? Response.json({ ok: 1, data: [{ name: 'sample.pl', price: 200, currency: 'PLN', type: 'listing' }] })
    : new Response('private-data', { status: 403 }), async call => {
    const res = await call(listings, { query: 'sample', tlds: ['pl'] });
    assert.equal(res.coverage.partial, true);
    assert.equal(res.listings.length, 1);
    assert.equal(res.listings[0].provider, 'aftermarket-pl');
    assert.ok(!JSON.stringify(res).includes('private-data'));
  });
});

test('Gname signs sorted forms and separates unconfirmed checks, TLD tariffs and all three market searches', async () => {
  const sent: Request[] = [];
  await withProvider('gname', req => {
    sent.push(req);
    const path = new URL(req.url).pathname;
    switch (path) {
      case '/api/domain/check': return Response.json(sent.length === 1
        ? { code: 1, data: { domain: 'sample.com', price: '12.90', premium: 0, min_register_period: 1 } }
        : { code: -1, data: { domain: 'taken.com' } });
      case '/api/domain/price': return Response.json({ code: 1, data: [{ Tld: 'com', Register: '10.90', Renew: '12' }] });
      case '/api/sales/list': return Response.json({ code: 1, data: [{ domain: 'sample.com', price: '123' }] });
      case '/api/bid/list': return Response.json({ code: 1, data: [{ domain: 'samples.com', status: 0, price_status: 3, price: 100 }] });
      case '/api/dropcatch/list': return Response.json({ code: 1, data: [{ domain: 'samplelab.com', deletion_date: '2030-01-01' }] });
      default: throw new Error('unexpected operation');
    }
  }, async call => {
    const first = (await call('compare_domain_prices', { domain: 'sample.com' })).comparison;
    assert.equal(first.consensusAvailable, null);
    assert.equal(first.availabilitySignals[0].source, 'gname');
    const [q] = first.quotes;
    assert.deepEqual([q.registrar, q.exact, q.registrationCost, q.currency], ['gname', true, 12.9, 'UNKNOWN']);
    const [tariff] = (await call('compare_domain_prices', { domain: 'taken.com' })).comparison.quotes;
    assert.deepEqual([tariff.registrar, tariff.exact, tariff.reportedAmount], ['gname', false, 10.9]);
    const res = await call(listings, sample);
    assert.deepEqual(res.listings.map((r: any) => [r.provider, r.domain, r.price]), [
      ['gname', 'sample.com', 123], ['gname', 'samples.com', undefined], ['gname', 'samplelab.com', undefined],
    ]);
    assert.equal(sent.length, 6);
    for (const req of sent) {
      assert.equal(new URL(req.url).origin, 'https://api.example.org');
      const form = new URLSearchParams(await req.text());
      const token = form.get('gntoken');
      form.delete('gntoken');
      assert.ok(form.has('appid') && form.has('gntime'));
      form.sort();
      assert.equal(token, createHash('md5').update(form.toString() + process.env.GNAME_APP_KEY).digest('hex').toUpperCase());
    }
  }, { GNAME_API_HOST: 'api.example.org' });
});

test('NameBio returns pending-delete order only for requested names and enforces five requests per day', async () => {
  const sent: Request[] = [];
  await withProvider('namebio', req => {
    sent.push(req);
    return Response.json([
      { domain: 'other.net', expires_on: '2030-12-01 19:00:00', order: 2 },
      { domain: 'sample.com', expires_on: '2030-12-01 19:00:00', order: 501 },
    ]);
  }, async call => {
    for (let i = 0; i < 5; i++) {
      const res = await call(listings, { query: 'sample' });
      assert.equal(res.listings.length, 1);
      assert.equal(res.listings[0].provider, 'namebio');
      assert.equal(res.listings[0].kind, 'pending delete 2030-12-01 #501');
    }
    assert.equal((await call(listings, { query: 'sample' })).coverage.partial, true);
  });
  assert.equal(sent.length, 5);
  assert.equal(sent[0].url, 'https://api.namebio.com/verisign');
  assert.deepEqual(await sent[0].json(), ['sample.com', 'sample.net']);
});

for (const [id, key, content] of [
  ['namebio', 'NAMEBIO_DROP_FILE', 'SAMPLE.COM:2030-12-31\n'],
  ['snapnames', 'SNAPNAMES_FILE', 'Domain,Other\n"sample.com","private"\nsample.net,100\n'],
  ['godaddy-inventory', 'GODADDY_INVENTORY_FILE', 'other.org\nSample.COM.\n'],
  ['dropcatch-drops', 'DROPCATCH_DROP_FILE', 'sample.com\tother'],
]) {
  test(id + ' reads an operator-pinned snapshot offline and refuses stale inventory', async () => {
    const file = join(tmpdir(), randomUUID() + '.txt');
    await writeFile(file, content, { flag: 'wx', mode: 0o600 });
    try {
      let requests = 0;
      await withProvider(id, () => { requests++; throw new Error('unexpected network'); }, async call => {
        const { listings: rows } = await call(listings, { ...sample, limit: 1 });
        assert.equal(rows.length, 1);
        assert.deepEqual([rows[0].domain, rows[0].provider], ['sample.com', id]);
        assert.ok(rows[0].asOf);
        await utimes(file, 1, 1);
        const expired = await call(listings, sample);
        assert.equal(expired.coverage.partial, true);
        assert.equal(expired.listings.length, 0);
        assert.ok(!JSON.stringify(expired).includes(file));
      }, { [key]: file });
      assert.equal(requests, 0);
    } finally { await rm(file, { force: true }); }
  });
}

test('ELITEDOMAINS separates gross term quotes from net tariff and discards simulation results', async () => {
  const requests: Request[] = [];
  await withProvider('elitedomains', req => {
    requests.push(req);
    const url = new URL(req.url);
    const name = url.searchParams.get('name');
    if (url.pathname === '/domains/prices') {
      return Response.json({ data: [{ tld: 'de', registrable: true, runtime: 12, price: { reg: 5, renew: 8 },
        interval: { reg: 'yearly', renew: 'yearly' }, promotion: { reg: { list_price: 7.5 } } }] });
    }
    if (url.pathname === '/backorder/droplist') {
      return Response.json({ data: [{ name: 'beispiel.de', type: 'rgp', dropdate: '2030-12-01' }] });
    }
    const response = { name, message: 'free', status: 'free', action: 'register', periods: [
      { months: 24, price_gross: 16.66 }, { months: 12, price_gross: 5.95 },
    ], renew: { price_gross: 9.52, interval: 'yearly' } };
    return Response.json(response, name === 'sandbox.de' ? { headers: { 'X-Simulation': '1' } } : {});
  }, async call => {
    const first = (await call('compare_domain_prices', { domain: 'beispiel.de' })).comparison;
    assert.equal(first.consensusAvailable, true);
    assert.equal(first.availabilitySignals[0].source, 'elitedomains');
    const q = first.cheapestQuote;
    assert.deepEqual([q.registrar, q.currency, q.totalInitialCost, q.renewalCost], ['elitedomains', 'EUR', 5.95, 9.52]);
    const second = (await call('compare_domain_prices', { domain: 'sandbox.de' })).comparison;
    assert.equal(second.consensusAvailable, null);
    assert.equal(second.availabilitySignals[0].status, 'failed');
    const [estimate] = second.quotes;
    assert.deepEqual([estimate.registrar, estimate.exact, estimate.registrationCost, estimate.feesIncluded],
      ['elitedomains', false, 5, false]);
    const row = (await call(listings, { query: 'beispiel', tlds: ['de'] })).listings[0];
    assert.deepEqual([row.provider, row.domain, row.kind], ['elitedomains', 'beispiel.de', 'estimated drop (rgp)']);
  });
  assert.ok(requests.every(req => req.method === 'GET' && req.headers.has('authorization')));
  assert.equal(requests[0].url, 'https://api.elitedomains.com/domains/check?name=beispiel.de');
});

test('DomainToolBelt distinguishes indexed names, metered live checks and shared aftermarket inventory', async () => {
  const sent: Request[] = [];
  await withProvider('domaintoolbelt', async req => {
    sent.push(req);
    const path = new URL(req.url).pathname;
    let data;
    if (path === '/v1/availability') {
      const { domains } = await req.clone().json();
      data = { domains: [...domains].reverse().map(domain => domain === 'sample.com'
        ? { domain, status: 'registered, for sale', for_sale: { price: 5000 } }
        : { domain, status: 'available', register_price: 9.25, renewal_price: 11, currency: 'EUR' }) };
    } else if (path === '/v1/available-names') data = [{ domain: 'sample.com' }];
    else if (path === '/v1/name-builder') data = { likely_available: [{ domain: 'samplelab.com' }] };
    else if (path === '/v1/for-sale') data = [{ domain: 'sample.com', marketplace: 'sedo', price: 5500, currency: 'GBP' }];
    else if (path === '/v1/auctions') data = [{ domain: 'samples.com', current_bid: 125, marketplace: 'godaddy', ends_at: end }];
    else if (path === '/v1/drops') data = [{ domain: 'samplesite.com', phase: 'pending' }];
    return Response.json({ data, as_of: new Date().toISOString() });
  }, async call => {
    const { results } = await call('discover_domain_options', { query: 'sample', tlds: ['com'], maxBaseNames: 1, maxResults: 5,
      shareBrief: true, includeUnavailable: true });
    const taken = results.find((r: any) => r.domain === 'sample.com');
    assert.deepEqual(taken.suggestedBy, ['domaintoolbelt']);
    assert.equal(taken.availability, false);
    assert.equal(taken.quotes.length, 0);
    const idea = results.find((r: any) => r.domain === 'samplelab.com');
    assert.deepEqual(idea.suggestedBy, ['domaintoolbelt']);
    assert.equal(idea.availability, null);
    assert.equal(idea.availabilitySignals[0].source, 'domaintoolbelt');
    assert.equal(idea.quotes[0].reportedAmount, 9.25);
    assert.equal(idea.quotes[0].currency, 'EUR');
    assert.equal(idea.quotes[0].exact, true);
    const offers = (await call(listings, sample)).listings;
    assert.deepEqual(offers.map((r: any) => [r.provider, r.upstream, r.domain, r.price]), [
      ['domaintoolbelt', 'sedo', 'sample.com', 5500],
      ['domaintoolbelt', 'godaddy', 'samples.com', 125],
      ['domaintoolbelt', 'domaintoolbelt', 'samplesite.com', undefined],
    ]);
  });
  assert.ok(sent.every(req => req.headers.get('DTB-Version') === '2026-11-01' && req.headers.has('authorization')));
  const batch = sent.filter(r => r.method === 'POST');
  assert.equal(batch.length, 1);
  assert.deepEqual((await batch[0].json()).domains.sort(), ['sample.com', 'samplelab.com']);
});

for (const discovery of [true, false]) {
  test('FreedDomains ' + (discovery ? 'suggestion' : 'drop listing') + ' preserves attribution', async () => {
    let request: Request | undefined;
    await withProvider('freeddomains', req => {
      request = req;
      return new Response('domain,status\n"sample.com","pending"\ninvalid,unknown\n');
    }, async call => {
      if (discovery) {
        const { results } = await call('discover_domain_options', { query: 'sample', tlds: ['com'], maxBaseNames: 1, shareBrief: true });
        const row = results.find((r: any) => r.domain === 'sample.com');
        assert.equal(row.availability, null);
        assert.deepEqual(row.suggestionCredits, [{ provider: 'freeddomains', url: 'https://freeddomains.com/' }]);
      } else {
        const row = (await call(listings, sample)).listings[0];
        assert.deepEqual([row.provider, row.domain, row.url], ['freeddomains', 'sample.com', 'https://freeddomains.com/']);
      }
    });
    const url = new URL(request!.url);
    assert.equal(url.pathname, '/api/listings');
    assert.equal(url.searchParams.get('format'), 'csv');
    assert.equal(url.searchParams.has('avail'), discovery);
  });
}

test('Domain Weight uses the Pro CSV header and keeps keyword filtering local', async () => {
  const sent: Request[] = [];
  await withProvider('domainweight', req => {
    sent.push(req);
    return new Response('Domain,Reason\nsample.com,"available, seen"\nother.com,other\nsample.net,other\n');
  }, async call => {
    const { results } = await call('discover_domain_options', { query: 'sample', tlds: ['com'], maxBaseNames: 1, shareBrief: true });
    const idea = results.find((r: any) => r.domain === 'sample.com');
    assert.deepEqual(idea.suggestedBy, ['domainweight']);
    assert.equal(idea.availability, null);
    const { listings: rows } = await call(listings, sample);
    assert.equal(rows.length, 1);
    assert.deepEqual([rows[0].provider, rows[0].domain], ['domainweight', 'sample.com']);
  });
  assert.deepEqual(sent.map(req => new URL(req.url).searchParams.get('status')), ['available', 'dropping']);
  assert.ok(sent.every(req => req.headers.has('X-API-Key') && !req.url.includes('sample') && !req.url.includes('key=')));
});
