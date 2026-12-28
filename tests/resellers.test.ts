// Constructed offline from vendor wire examples and field descriptions in
// docs/providers/resellers.json. No provider traffic or captured account data.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { withProvider } from './helpers.js';
import { providers } from '../src/providers/resellers.js';

const domain = 'sample.com';
const domains = [domain, 'second.com', 'omitted.com'];
const discovery = { query: 'sample', tlds: ['com'], maxBaseNames: 1, maxResults: 5, includeUnavailable: true, shareBrief: true };
const resale = { query: 'sample', tlds: ['com'], limit: 3 };
const batch = { query: 'sample', domains };
const auth = 'Basic ' + Buffer.from(['fixture', 'fixture'].join(':')).toString('base64');
const locate = (rows: any[], name = domain) => rows.find(row => row.domain === name);
const suggested = (data: any, id: string) => assert.deepEqual(locate(data.results, 'samplelab.com').suggestedBy, [id]);

function assertBatch(reply: any, provider: string, expected: string[], upstream = provider) {
  for (const [i, domain] of domains.entries()) {
    const row = locate(reply.ranking, domain);
    const [signal] = row.availabilitySignals;
    assert.equal(signal.source, provider);
    assert.equal(signal.upstream, upstream);
    assert.equal(signal.status, expected[i]);
    if (expected[i] === 'failed') assert.equal(row.availability, null);
  }
  assert.equal(reply.coverage.partial, true);
}

function listing(data: any, id: string, price?: number, currency?: string) {
  assert.equal(data.listings.length, 1);
  const [item] = data.listings;
  assert.equal(item.domain, 'samplebuy.com');
  assert.equal(item.provider, id);
  assert.equal(item.price, price);
  assert.equal(item.currency, currency);
}

test('Domain Name API matches partial batches despite a failed envelope and preserves minimum term', async () => {
  const requests: Request[] = [];
  const row = { domainName: domain, status: 'AVAILABLE', isPremium: false, period: 2, price: 52, currency: 'TRY' };
  await withProvider('domainnameapi', req => {
    requests.push(req);
    if (req.url.includes('bulk-search')) return Response.json({ success: false, infos: [
      { domainName: 'second.com', status: 'NOTAVAILABLE' }, { ...row, domainName: 'SAMPLE.COM.' },
    ] });
    if (req.method === 'POST') return Response.json({ success: true,
      info: { ...row, isPremium: true, period: 1, isDocumentRequired: true } });
    return Response.json({ items: [{ name: 'com', prices: [{ priceGroup: 'Standard',
      register: [{ period: 1, price: 14, currency: 'TRY' }], renew: [{ period: 1, price: 8, currency: 'USD' }],
    }] }] });
  }, async call => {
    const reply = await call('assess_domain_candidates', batch);
    assertBatch(reply, 'domainnameapi', ['available', 'registered', 'failed']);
    const { cheapestQuote: quote, quotes } = locate(reply.ranking);
    assert.equal(quote.registrar, 'domainnameapi');
    assert.equal(quote.totalInitialCost, 52);
    assert.equal(quote.minimumRegistrationYears, 2);
    assert.equal(quote.registrationCost, undefined);
    assert.equal(quote.currency, 'TRY');
    const estimate = locate(reply.ranking, 'second.com').quotes.find((q: any) => !q.exact);
    assert.equal(estimate.registrationCost, 14);
    assert.equal(estimate.renewalCost, undefined);
    assert.equal(estimate.registrar, 'domainnameapi');
    const { comparison } = await call('compare_domain_prices', { domain });
    assert.equal(comparison.status, 'restricted');
    assert.equal(comparison.cheapestQuote, null);
    assert.ok(comparison.quotes[0].premium);
    assert.equal(requests[0].url, 'https://api.domainresellerapi.com/api/v1/domains/bulk-search');
    assert.deepEqual(await requests[0].json(), domains.map(domainName => ({ domainName })));
    assert.deepEqual(await requests.at(-1)!.json(), { domainName: domain });
    assert.equal(requests[1].method, 'GET');
    assert.ok(requests.every(r => r.headers.get('__reseller') && r.headers.get('X-API-KEY')));
  });
});

test('Atak Domain avoids bulk, shows tax, and keeps suggestions separate from TLD estimates', async () => {
  const sent: Request[] = [];
  await withProvider('atakdomain', req => {
    sent.push(req);
    if (req.url.includes('/suggestions?')) return Response.json([{ domainName: 'samplelab.com', availability: 'Available' }]);
    if (req.url.endsWith('/tlds/com/prices')) return Response.json({ tld: 'com', prices: [
      { type: 'registration', period: 1, price: 13, currency: 'EUR' },
      { type: 'renewal', period: 1, price: 14, currency: 'EUR' },
    ] });
    return Response.json({ domainName: domain, availability: 'Available', isPremiumName: false,
      totalPrice: 12, currency: 'EUR', period: 1, vat: 2.4 });
  }, async call => {
    const exact = (await call('compare_domain_prices', { domain })).comparison;
    assert.equal(exact.cheapestQuote.totalInitialCost, 14.4);
    assert.equal(exact.cheapestQuote.registrar, 'atakdomain');
    assert.equal(exact.availabilitySignals[0].source, 'atakdomain');
    assert.equal(sent[0].url, 'https://api.atakdomain.com/api/v1/domains/availability?domainName=sample.com');
    const options = await call('discover_domain_options', discovery);
    suggested(options, 'atakdomain');
    const candidate = locate(options.results, 'samplelab.com');
    assert.equal(candidate.availability, null);
    assert.equal(candidate.quotes[0].registrar, 'atakdomain');
    assert.equal(candidate.quotes[0].exact, false);
    assert.equal(candidate.quotes[0].renewalCost, 14);
    assert.ok(sent.every(r => r.method === 'GET' && r.headers.get('Authorization') === auth));
    assert.equal(sent.filter(r => r.url.includes('/availability')).length, 1);
  });
});

for (const id of ['resellerclub', 'resellerclub-india', 'logicboxes', 'netearthone', 'whois-com']) {
  test(id + ' uses its own account and marks shared LogicBoxes evidence, quotes and marketplace', async () => {
    const urls: URL[] = [];
    await withProvider(id, req => {
      const url = new URL(req.url);
      urls.push(url);
      if (url.pathname === '/api/domains/v5/suggest-names.json') return Response.json({ 'samplelab.com': 'available' });
      if (url.pathname === '/api/domains/premium/available.json') return Response.json({ 'samplebuy.com': '880' });
      if (url.pathname === '/api/products/reseller-cost-price.json') return Response.json({
        domcno: { addnewdomain: { 1: '15' }, renewdomain: { 1: '16' } },
      });
      return Response.json({ 'SECOND.COM': { status: 'regthroughothers' }, 'sample.com': { status: 'available',
        costHash: { create: '112', renew: '90', early_access_fee: '10', sellingCurrencySymbol: 'EUR' } } });
    }, async call => {
      const response = await call('assess_domain_candidates', batch);
      assertBatch(response, id, ['premium', 'registered', 'failed'], 'logicboxes');
      const row = locate(response.ranking);
      assert.equal(row.cheapestQuote, null);
      const [quote] = row.quotes;
      assert.equal(row.quotes.length, 1, 'Standard catalog rates must not be applied to premium names');
      const estimate = locate(response.ranking, 'second.com').quotes[0];
      assert.equal(quote.registrar, id);
      assert.equal(quote.reportedAmount, 112);
      assert.equal(quote.mandatoryFees, 10);
      assert.equal(quote.currency, 'EUR');
      assert.equal(estimate.registrationCost, 15);
      assert.equal(estimate.exact, false);
      assert.equal(estimate.registrar, id);
      assert.equal(estimate.currency, 'UNKNOWN');
      suggested(await call('discover_domain_options', discovery), id);
      listing(await call('search_domain_listings', resale), id, 880, 'UNKNOWN');
      assert.ok(urls.every(url => url.searchParams.has('auth-userid') && url.searchParams.has('api-key')));
      assert.equal(urls[0].host, 'domaincheck.httpapi.com');
      assert.deepEqual(urls[0].searchParams.getAll('domain-name'), ['sample', 'second', 'omitted']);
      assert.equal(urls[0].searchParams.get('tlds'), 'com');
      assert.equal(urls.at(-1)?.searchParams.get('key-word'), 'sample');
    });
  });
}

test('LogicBoxes avoids a Cartesian product and gates IDN language selection', async () => {
  const urls: URL[] = [];
  await withProvider('logicboxes', req => {
    const url = new URL(req.url);
    if (url.pathname.includes('/domains/')) urls.push(url);
    return Response.json({});
  }, async call => {
    const reply = await call('assess_domain_candidates', { ...batch, domains: ['one.org', 'two.com', 'münchen.de'] });
    assert.equal(urls.length, 2);
    assert.deepEqual(urls.map(u => [u.searchParams.get('tlds'), u.searchParams.get('domain-name')]),
      [['org', 'one'], ['com', 'two']]);
    assert.equal(locate(reply.ranking, 'xn--mnchen-3ya.de').status, 'unsupported');
  });
});

test('Openprovider pricing distinguishes premium from reseller price and suggestions', async () => {
  const sent: Request[] = [];
  await withProvider('openprovider', req => {
    sent.push(req);
    if (req.url.endsWith('/suggest-name')) return Response.json({ code: 0, data: { results: [{ name: 'samplelab.com' }] } });
    return Response.json({ code: 0, data: { results: [
      { domain: 'second.com', status: 'active' },
      { domain, status: 'free', is_premium: true, premium: { price: { create: 850 }, currency: 'USD' },
        price: { reseller: { currency: 'EUR', price: 10 } } },
    ] } });
  }, async call => {
    const reply = await call('assess_domain_candidates', batch);
    assertBatch(reply, 'openprovider', ['premium', 'unavailable', 'failed']);
    const [quote] = locate(reply.ranking).quotes;
    assert.equal(quote.registrar, 'openprovider');
    assert.equal(quote.reportedAmount, 850);
    assert.equal(quote.currency, 'USD');
    assert.equal(locate(reply.ranking).cheapestQuote, null);
    suggested(await call('discover_domain_options', discovery), 'openprovider');
    assert.ok(sent.every(r => r.headers.get('Authorization')?.startsWith('Bearer ')));
    assert.equal(sent[0].url, 'https://api.openprovider.eu/v1/domains/check');
    assert.deepEqual((await sent[0].json()).domains[0], { name: 'sample', extension: 'com' });
    assert.equal((await sent[1].json()).provider, 'namestudio');
  });
});

test('Netistrar only accepts live confirmations, preserving account currency unknown', async () => {
  const sent: Request[] = [];
  await withProvider('netistrar', req => {
    sent.push(req);
    if (req.method === 'POST') return Response.json({ suggestions: [{ domainName: 'samplelab.com', availability: 'HINTED_AVAILABLE' }] });
    const domainName = new URL(req.url).pathname.split('/').at(-1);
    return Response.json({ domainName, availability: domainName === domain ? 'AVAILABLE' : 'HINTED_AVAILABLE',
      pricingType: 'STANDARD', prices: { registration: [{ numberOfYears: 1, confirmedBuyPrice: 7.4, priceType: 'STANDARD' }] } });
  }, async call => {
    const options = await call('discover_domain_options', discovery);
    suggested(options, 'netistrar');
    assert.equal(locate(options.results, 'samplelab.com').availability, null);
    const exact = locate(options.results);
    assert.equal(exact.availabilitySignals[0].source, 'netistrar');
    assert.equal(exact.availability, true);
    assert.equal(exact.quotes[0].registrar, 'netistrar');
    assert.equal(exact.quotes[0].registrationCost, 7.4);
    assert.equal(exact.cheapestQuote, null);
    assert.ok(sent.every(req => new URL(req.url).searchParams.has('apiSecret')));
    assert.equal(new URL(sent[0].url).pathname, '/domains/hinted');
    assert.equal((await sent[0].json()).searchString, 'sample');
  });
});

test('CentralNic matches named rows, limits DomainPrice to single checks, and keeps Sedo separate', async () => {
  const sent: Request[] = [];
  await withProvider('centralnic', req => {
    sent.push(req);
    const { pathname } = new URL(req.url);
    if (pathname === '/api/call') return new Response('[RESPONSE]\ncode = 200\nproperty[domain][0] = samplebuy.com\nproperty[minimum price][0] = 920\nEOF');
    if (pathname.endsWith('/suggestion')) return Response.json({ code: 200, property: { name: ['samplelab.com'] } });
    if (pathname.endsWith('/price')) return Response.json({ code: 200, property: {
      domain, type: 'ADD', price: '14.65', currency: 'EUR', period: 1, periodtype: 'YEAR', premium: '0',
    } });
    const one = new URL(req.url).searchParams.getAll('domain').length === 1;
    return Response.json({ code: 200, property: { domain: one ? [domain] : ['second.com', domain],
      domaincheck: one ? ['210 Available'] : ['211 Taken', '210 Available'] } });
  }, async call => {
    assertBatch(await call('assess_domain_candidates', batch), 'centralnic', ['available', 'unavailable', 'failed']);
    assert.equal(sent.length, 1);
    const exact = (await call('compare_domain_prices', { domain })).comparison;
    assert.equal(exact.cheapestQuote.totalInitialCost, 14.65);
    assert.equal(exact.cheapestQuote.registrar, 'centralnic');
    suggested(await call('discover_domain_options', discovery), 'centralnic');
    const market = await call('search_domain_listings', resale);
    listing(market, 'centralnic', 920, 'UNKNOWN');
    assert.equal(market.listings[0].upstream, 'sedo');
    assert.ok(sent.slice(0, -1).every(r => r.headers.get('Authorization') === auth));
    assert.equal(new URL(sent.at(-1)!.url).searchParams.get('command'), 'QueryAftermarketList');
    assert.deepEqual(new URL(sent[0].url).searchParams.getAll('domain'), domains);
  });
});

test('InterNetX DomainStudio WHOIS free remains unknown and aftermarket is separate', async () => {
  const sent: Request[] = [];
  await withProvider('internetx', async req => {
    sent.push(req.clone());
    const { sources } = await req.json();
    const row = (domain: string, status: string) => ({ domain, source: 'CUSTOM', services: {
      whois: { status: 'SUCCESS', data: { status } },
    } });
    const data = sources.market ? [{ source: 'MARKET', domain: 'samplebuy.com' }] :
      sources.suggestion ? [{ source: 'SUGGESTION', domain: 'samplelab.com' }] :
      [row('second.com', 'ASSIGNED'), row(domain, 'FREE')];
    return Response.json({ status: { type: 'SUCCESS' }, data });
  }, async call => {
    const reply = await call('assess_domain_candidates', batch);
    assertBatch(reply, 'internetx', ['unknown', 'registered', 'failed']);
    assert.equal(locate(reply.ranking).availability, null);
    suggested(await call('discover_domain_options', discovery), 'internetx');
    listing(await call('search_domain_listings', resale), 'internetx');
    assert.equal(sent[0].url, 'https://api.autodns.com/v1/domainstudio');
    assert.equal(sent[0].headers.get('Authorization'), auth);
    assert.deepEqual((await sent[0].json()).sources.custom.domains, domains);
  });
});

test('Enom v1 DomainList, v2 exact prices, name suggestions and Sedo listings', async () => {
  const params: URLSearchParams[] = [];
  await withProvider('enom', req => {
    const url = new URL(req.url);
    const args = url.searchParams;
    params.push(args);
    if (url.hostname !== 'reseller.enom.com') return new Response(null, { status: 400 });
    const envelope = (body: string) => new Response(
      '<interface-response>' + body + '<Done>true</Done><ErrCount>0</ErrCount></interface-response>');
    if (args.get('command') === 'PL_Search') {
      return envelope('<results><item><domain><![CDATA[samplebuy.com]]></domain><price>750</price></item><currency>eur</currency></results>');
    }
    if (args.get('command') === 'GetNameSuggestions') {
      return envelope('<results><item><Sld>samplelab</Sld><Tld>com</Tld></item></results>');
    }
    if (args.get('Version') === '1') {
      return new Response('DomainName1=second.com\nRRPCode1=211\nDomainName2=sample.com\nRRPCode2=210\nErrCount=0\nDone=true');
    }
    return envelope('<Domains><Domain><Name>sample.com</Name><RRPCode>210</RRPCode><IsPremium>True</IsPremium>' +
      '<Prices><Currency>USD</Currency><Registration>92.24</Registration><Renewal>98</Renewal></Prices>' +
      '<Properties><MinRegYear>1</MinRegYear></Properties></Domain></Domains>');
  }, async call => {
    assertBatch(await call('assess_domain_candidates', batch), 'enom', ['available', 'unavailable', 'failed']);
    const { comparison } = await call('compare_domain_prices', { domain });
    assert.equal(comparison.status, 'premium');
    assert.equal(comparison.cheapestQuote.registrar, 'enom');
    assert.equal(comparison.cheapestQuote.registrationCost, 92.24);
    suggested(await call('discover_domain_options', discovery), 'enom');
    listing(await call('search_domain_listings', resale), 'enom', 750, 'EUR');
    assert.equal(params[0].get('DomainList'), domains.join(','));
    assert.equal(params[1].get('SLD'), 'sample');
    assert.equal(params[1].get('IncludePrice'), '1');
    assert.ok(params.every(args => args.get('uid') && args.get('pw')));
  });
});

test('OpenSRS XCP bypasses cached availability, validates signature, and separates premium resale', async () => {
  const sent: { body: string; signature: string | null; user: string | null }[] = [];
  const field = (key: string, data: string) => '<item key="' + key + '">' + data + '</item>';
  const assoc = (v: string) => '<dt_assoc>' + v + '</dt_assoc>';
  const envelope = (attrs: string, code = '200') => new Response(
    '<OPS_envelope><body><data_block>' + assoc(field('action', 'REPLY') + field('response_code', code) +
      field('is_success', '1') + field('attributes', assoc(attrs))) + '</data_block></body></OPS_envelope>');
  const items = (key: string, name: string) => field(key, assoc(field('is_success', '1') + field('items',
    '<dt_array>' + field('0', assoc(field('domain', name) + field('price', '180') +
      field('status', 'available'))) + '</dt_array>')));
  await withProvider('opensrs', async req => {
    const body = await req.text();
    sent.push({ body, signature: req.headers.get('X-Signature'), user: req.headers.get('X-Username') });
    if (body.includes('GET_PRICE')) return envelope(field('prices', assoc(field('2', '44.60') + field('1', '22.30'))));
    if (body.includes('NAME_SUGGEST')) return envelope(body.includes('premium_make_offer')
      ? items('premium', 'samplebuy.com') : items('suggestion', 'samplelab.com'));
    return envelope(field('status', 'available'), '210');
  }, async call => {
    const { comparison } = await call('compare_domain_prices', { domain });
    assert.equal(comparison.availabilitySignals[0].source, 'opensrs');
    assert.equal(comparison.cheapestQuote.registrar, 'opensrs');
    assert.equal(comparison.cheapestQuote.registrationCost, 22.3);
    assert.equal(comparison.cheapestQuote.feesIncluded, true);
    suggested(await call('discover_domain_options', { ...discovery, query: 'sample & text' }), 'opensrs');
    listing(await call('search_domain_listings', resale), 'opensrs', 180, 'USD');
    const sign = (v: string) => createHash('md5').update(v + process.env.OPENSRS_API_KEY!).digest('hex');
    assert.equal(sent[0].signature, sign(sign(sent[0].body)));
    assert.ok(sent.every(req => req.user && !req.body.includes(req.user)));
    assert.ok(sent[0].body.includes(field('no_cache', '1')));
    assert.ok(sent[2].body.includes('sample &amp; text'));
  });
});

test('Reseller providers disabled and missing credentials send no traffic', async () => {
  let sent = 0;
  for (const provider of providers) {
    for (const disabled of [true, false]) {
      await withProvider(provider.id, () => { sent++; return Response.json({}); }, async call => {
        const { coverage } = await call('compare_domain_prices', { domain });
        assert.equal(coverage.partial, true);
        assert.deepEqual(coverage.used, []);
      }, disabled ? { DOMAIN_PROVIDERS: 'rdap' } : { [provider.credentials[0]]: undefined });
    }
  }
  assert.equal(sent, 0);
});

test('Malformed envelopes never count as confirmations and do not reflect upstream messages', async () => {
  await withProvider('enom', () => new Response(
    '<interface-response><Done>true</Done><ErrCount>1</ErrCount><Err1>private response</Err1>' +
    '<Domains><Domain><Name>sample.com</Name><RRPCode>210</RRPCode></Domain></Domains></interface-response>'),
  async call => {
    const response = await call('compare_domain_prices', { domain });
    assert.equal(response.comparison.status, 'failed');
    assert.ok(!JSON.stringify(response).includes('private response'));
  });
});
