// Synthetic responses shaped after each linked API example or SDK type in docs/providers/asia.json.
// No upstream requests. The test helper assigns dummy values only to the selected provider.
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { withProvider } from './helpers.js';

const domain = 'sample.com';
const compare = 'compare_domain_prices';
const resale = 'search_domain_listings';
const assess = 'assess_domain_candidates';
const discover = 'discover_domain_options';
const pair = { query: 'sample', domains: [domain, 'sample.net'] };
const ideas = { query: 'sample', maxBaseNames: 1, maxResults: 3, tlds: ['com'], shareBrief: true };
type Row = { domain: string; availabilitySignals: { source: string; status: string }[] };

function checkPair(ranking: Row[], id: string, second = 'unavailable') {
  const statuses = ranking.map(row => [row.domain, row.availabilitySignals[0].source, row.availabilitySignals[0].status]);
  assert.deepEqual(statuses.sort(), [[domain, id, 'available'], ['sample.net', id, second]]);
}

test('Alibaba Cloud signs CheckDomain and fixed-price RPCs, separates yuan rates and USD fees', async () => {
  const requests: Request[] = [];
  await withProvider('alibaba-cloud', req => {
    requests.push(req);
    if (req.headers.get('x-acs-action') === 'CheckIntlFixPriceDomainStatus') {
      return Response.json({ Module: { Domain: domain, Price: 130, Currency: 'RMB' } });
    }
    const name = new URL(req.url).searchParams.get('DomainName');
    return Response.json({ DomainName: name, Avail: '1', Premium: name === domain ? 'true' : 'false', Price: 140,
      StaticPriceInfo: { PriceInfo: [{ action: 'activate', period: 12, money: 86 }] } });
  }, async call => {
    const { comparison } = await call(compare, { domain });
    assert.equal(comparison.availabilitySignals[0].source, 'alibaba-cloud');
    assert.equal(comparison.status, 'premium');
    assert.equal(comparison.cheapestQuote.currency, 'USD');
    assert.equal(comparison.cheapestQuote.registrationCost, 140);
    const standard = (await call(compare, { domain: 'sample.net' })).comparison;
    assert.equal(standard.quotes[0].currency, 'CNY');
    assert.equal(standard.quotes[0].registrationCost, 86);
    assert.equal(standard.quotes[0].exact, false);
    const [listing] = (await call(resale, { query: domain })).listings;
    assert.equal(listing.provider, 'alibaba-cloud');
    assert.equal(listing.price, 130);
    assert.equal(listing.currency, 'CNY');
  });
  assert.equal(requests[0].method, 'POST');
  assert.equal(new URL(requests[0].url).host, 'domain.aliyuncs.com');
  assert.equal(new URL(requests[0].url).searchParams.get('FeeCurrency'), 'USD');
  assert.equal(requests[0].headers.get('x-acs-version'), '2018-01-29');
  assert.match(requests[0].headers.get('authorization')!, /^ACS3-HMAC-SHA256 .*Signature=[a-f0-9]{64}$/);
  assert.equal(new URL(requests[2].url).searchParams.get('Domain'), domain);
});

test('Tencent signs exact, catalog and pre-release/auction queries and preserves CNY', async () => {
  const calls = new Map<string, any>();
  let signed = false;
  await withProvider('tencent-cloud', async req => {
    const op = req.headers.get('x-tc-action')!;
    const body = await req.json();
    calls.set(op, body);
    signed = req.headers.get('authorization')!.startsWith('TC3-HMAC-SHA256 ') &&
      req.headers.get('x-tc-version') === '2018-08-08' && req.url === 'https://domain.tencentcloudapi.com/';
    const payloads: Record<string, object> = {
      CheckDomain: { DomainName: body.DomainName, Available: body.DomainName === domain,
        Premium: false, Period: 1, RealPrice: 80, Price: 99 },
      DescribeDomainPriceList: { PriceList: [{ Operation: 'new', Tld: '.net', RealPrice: 99, Year: 1 }] },
      DescribePreReleaseList: { PreReleaseList: [{ Domain: domain, Price: 540 }] },
      DescribePreAuctionList: { PreAuctionList: [{ Domain: 'sample.net', Price: 432 }] },
    };
    return Response.json({ Response: payloads[op] });
  }, async call => {
    const { ranking } = await call(assess, pair);
    checkPair(ranking, 'tencent-cloud');
    assert.equal(ranking[0].cheapestQuote.currency, 'CNY');
    assert.equal(ranking[0].cheapestQuote.registrationCost, 80);
    assert.equal(ranking[1].quotes[0].exact, false);
    assert.equal(ranking[1].quotes[0].registrationCost, 99);
    const { listings } = await call(resale, { query: 'sample' });
    assert.deepEqual(listings.map((x: any) => [x.kind, x.provider, x.price]),
      [['pre-release', 'tencent-cloud', 540], ['auction', 'tencent-cloud', 432]]);
  });
  assert.ok(signed);
  assert.equal(calls.get('CheckDomain').Period, '1');
  assert.deepEqual(calls.get('DescribeDomainPriceList').TldList, ['.net']);
  assert.equal(calls.get('DescribePreReleaseList').Keywords, 'sample');
});

test('Huawei Cloud v2 distinguishes success, high-value and invalid statuses without a price', async () => {
  const requests: Request[] = [];
  await withProvider('huawei-cloud', async req => {
    requests.push(req);
    const { domain_name } = await req.json();
    return Response.json({ availability: domain_name === domain ? '1' : domain_name === 'sample.net' ? '-2' : 1 });
  }, async call => {
    const { ranking } = await call(assess, pair);
    checkPair(ranking, 'huawei-cloud', 'unknown');
    assert.deepEqual(ranking[0].quotes, []);
    assert.equal((await call(compare, { domain: 'sample.org' })).comparison.status, 'failed');
  });
  assert.equal(requests[0].url, 'https://domain.myhuaweicloud.com/v2/domains/actions/check-domain-availability');
  assert.equal(requests[0].headers.get('x-auth-token'), 'fixture');
});

test('Domani verifies suggestions, distinguishes registry flags from unavailable and attributes secondary listings', async () => {
  const calls: URL[] = [];
  await withProvider('domani', req => {
    const url = new URL(req.url);
    calls.push(url);
    if (url.pathname.endsWith('/suggest')) return Response.json({ suggestions: [{ domain: 'samples.com' }] });
    if (url.pathname.endsWith('/tlds')) return Response.json({ tlds: [{ tld: 'net', registration: 12 }] });
    const names = url.searchParams.get('domains')!.split(',');
    return Response.json({ results: names.reverse().map(name => ({
      domain: name, available: name !== 'sample.net', price: 15, currency: 'USD',
      ...name === 'sample.net' ? { registry_status: 'reserved' } : {},
      ...url.searchParams.get('source') === 'all' ? { available: false, for_sale: { price: 110, currency: 'USD', source: 'Sedo' } } : {},
    })) });
  }, async call => {
    const { ranking } = await call(assess, pair);
    checkPair(ranking, 'domani', 'reserved');
    assert.equal(ranking[0].cheapestQuote.registrar, 'domani');
    assert.equal(ranking[1].quotes[0].registrationCost, 12);
    assert.equal(ranking[1].quotes[0].exact, false);
    const { results } = await call(discover, ideas);
    assert.deepEqual(results.find((r: Row) => r.domain === 'samples.com').suggestedBy, ['domani']);
    const [listing] = (await call(resale, { query: domain })).listings;
    assert.deepEqual([listing.provider, listing.upstream, listing.price], ['domani', 'sedo', 110]);
  });
  assert.equal(calls[0].searchParams.get('domains'), pair.domains.join(','));
  assert.ok(calls.some(u => u.searchParams.get('prompt') === 'sample'));
});

test('MuuMuu groups suffixes and keeps JPY taxes and service fees without inventing a term', async () => {
  const requests: Request[] = [];
  await withProvider('muumuu-domain', req => {
    requests.push(req);
    return Response.json({ data: { results: [
      { fqdn: 'sample.net', availability: 'unavailable', 'unavailable-reason': 'maintenance' },
      { fqdn: domain, availability: 'available', total: 1100, 'service-fee': 25, tax: 100, currency: 'JPY' },
    ] } });
  }, async call => {
    const { ranking } = await call(assess, pair);
    checkPair(ranking, 'muumuu-domain', 'unknown');
    const [quote] = ranking[0].quotes;
    assert.equal(quote.registrar, 'muumuu-domain');
    assert.equal(quote.mandatoryFees, 125);
    assert.equal(quote.totalInitialCost, 1100);
    assert.equal(quote.currency, 'JPY');
    assert.equal(quote.minimumRegistrationYears, undefined);
    assert.deepEqual((await call(discover, ideas)).results[0].suggestedBy, ['muumuu-domain']);
  });
  assert.equal(requests[0].headers.get('authorization'), 'Bearer fixture');
  assert.equal(new URL(requests[0].url).searchParams.get('tlds'), 'com,net');
});

test('West.cn requests suffix group, account estimate and one-price resale separately', async () => {
  const calls: URLSearchParams[] = [];
  await withProvider('west-cn', async req => {
    const fields = new URLSearchParams(await req.text());
    calls.push(fields);
    const op = new URL(req.url).searchParams.get('act');
    const data = op === 'getprice' ? { buyprice: 90, renewprice: 96, buyyear: 1 }
      : op === 'check' ? { domain, price: 540 } : [{ name: 'sample.net', avail: 0 }, { name: domain, avail: 1, price: 100 }];
    return Response.json({ result: 200, data });
  }, async call => {
    const { ranking } = await call(assess, pair);
    assert.equal(ranking[0].availabilitySignals[0].source, 'west-cn');
    assert.equal(ranking[0].status, 'premium');
    assert.equal(ranking[0].quotes[0].reportedAmount, 100);
    assert.equal(ranking[1].status, 'unavailable');
    assert.equal(ranking[1].quotes[0].exact, false);
    assert.equal(ranking[1].quotes[0].registrationCost, 90);
    const [listing] = (await call(resale, { query: domain })).listings;
    assert.deepEqual([listing.provider, listing.price], ['west-cn', 540]);
  });
  assert.equal(calls[0].get('domain'), 'sample');
  assert.equal(calls[0].get('suffix'), '.com,.net');
  assert.match(calls[0].get('token')!, /^[a-f0-9]{32}$/);
});

for (const [id, key, auth, data] of [
  ['value-domain', 'domainnames', 'Bearer fixture', { results: [
    { domainname: 'sample.net', status: '211 Domain name not available' },
    { domainname: 'SAMPLE.COM.', status: '210 Domain name available' },
  ] }],
  ['nicenic', 'domains', 'fixture:fixture', { code: 0, data: { 'sample.net': 'unavailable', 'sample.com': 'available' } }],
  ['dotly', 'domains', 'fixture', { periodYears: 1, domains: [
    { domain: 'sample.net', available: false, status: 'unavailable' },
    { domain, available: true, status: 'available', priceIdr: 66000 },
  ] }],
] as const) {
  test(`${id} sends a single authenticated batch and flags the missing item`, async () => {
    const requests: Request[] = [];
    const domains = [...pair.domains, 'sample.org'];
    await withProvider(id, req => {
      requests.push(req);
      if (new URL(req.url).searchParams.get('action') === 'get_price') return Response.json({ code: 0, data: [
        { domain, type: 'register', currency: 'CNY', price: 98, is_premium: false },
        { domain, type: 'renew', currency: 'USD', price: 46 },
      ] });
      return Response.json(data);
    }, async call => {
      const { ranking } = await call(assess, { ...pair, domains });
      checkPair(ranking.filter((r: Row) => r.domain !== 'sample.org'), id);
      assert.equal(ranking.find((r: Row) => r.domain === 'sample.org').status, 'failed');
      if (id === 'dotly') {
        assert.equal(ranking[0].cheapestQuote.currency, 'IDR');
        assert.equal(ranking[0].cheapestQuote.registrationCost, 66000);
      }
      if (id === 'nicenic') {
        assert.equal(ranking[0].cheapestQuote.currency, 'CNY');
        assert.equal(ranking[0].cheapestQuote.registrationCost, 98);
        assert.equal(ranking[0].cheapestQuote.renewalCost, undefined);
      }
    });
    assert.equal(requests.length, id === 'nicenic' ? 2 : 1);
    assert.equal(requests[0].headers.get(id === 'dotly' ? 'x-api-key' : 'authorization'), auth);
    assert.equal(new URL(requests[0].url).searchParams.get(key), domains.join(','));
  });
}

test('YOODOMAIN does not guarantee registry availability or specify a term', async () => {
  let auth;
  await withProvider('yoodomain', req => {
    auth = req.headers.get('authorization');
    return Response.json({ domain: new URL(req.url).searchParams.get('domain'), available: true, price: 14, currency: 'EUR' });
  }, async call => {
    const { comparison } = await call(compare, { domain });
    assert.equal(comparison.availabilitySignals[0].source, 'yoodomain');
    assert.equal(comparison.consensusAvailable, null);
    assert.equal(comparison.cheapestQuote, null);
    assert.equal(comparison.quotes[0].reportedAmount, 14);
    assert.equal(comparison.quotes[0].currency, 'EUR');
  });
  assert.equal(auth, 'Bearer fixture');
});

test('Computing ID uses account currency and rejects test-mode responses', async () => {
  const requests: Request[] = [];
  await withProvider('computing-id', req => {
    requests.push(req);
    const url = new URL(req.url);
    const name = url.searchParams.get('domain');
    if (!name) return Response.json({ data: [{ tld: '.net', register: { 1: 160000 } }], meta: { currency: 'IDR' } });
    return Response.json({ test_mode: name !== domain, data: { domain: name, available: true, purchasable: true,
      premium: false, price: { currency: 'IDR', register: { 1: 170000 }, renew: { 1: 215000 } } } });
  }, async call => {
    const { ranking } = await call(assess, pair);
    checkPair(ranking, 'computing-id', 'failed');
    assert.equal(ranking[0].cheapestQuote.renewalCost, 215000);
    assert.equal(ranking[1].quotes[0].exact, false);
    assert.equal(ranking[1].quotes[0].registrationCost, 160000);
  });
  assert.equal(requests[0].headers.get('authorization'), 'Bearer fixture');
  assert.equal(new URL(requests.at(-1)!.url).searchParams.get('tld'), 'net');
});

test('DEWABIZ v1 Swagger supports object response and separate account-tier catalog', async () => {
  const requests: Request[] = [];
  await withProvider('dewabiz', req => {
    requests.push(req);
    if (req.url.includes('/prices')) return Response.json({ data: [{
      domain_extension: { extension: '.com' }, currency: 'IDR', registration: { 1: 120000 }, renewal: { 1: '140000' },
    }] });
    const name = new URL(req.url).searchParams.get('domain');
    return Response.json({ success: true, data: { name, available: 1, is_premium_name: name === domain,
      is_limited_char: false, premium_registration_price: 1300000 } });
  }, async call => {
    const { comparison } = await call(compare, { domain });
    assert.equal(comparison.status, 'premium');
    assert.equal(comparison.availabilitySignals[0].source, 'dewabiz');
    assert.equal(comparison.quotes[0].reportedAmount, 1300000);
    assert.equal(comparison.quotes[0].currency, 'UNKNOWN');
    assert.equal(comparison.quotes.length, 1);
    const standard = (await call(compare, { domain: 'standard.com' })).comparison;
    assert.equal(standard.quotes[0].renewalCost, 140000);
    assert.equal(standard.quotes[0].exact, false);
  });
  assert.equal(new URL(requests[0].url).pathname, '/v1/domains/availability');
  assert.match(requests[0].headers.get('authorization')!, /^Basic /);
});

for (const mode of ['search', 'generate']) {
  test(`Rarist ${mode} retains live attribution and discards indexed confirmations`, async () => {
    const paths: string[] = [];
    let auth;
    await withProvider('rarist', async req => {
      auth = req.headers.get('authorization');
      const path = new URL(req.url).pathname;
      paths.push(path);
      if (path.endsWith('/generate')) return Response.json({ names: [{ label: 'sample' }] });
      if (path.endsWith('/search')) return Response.json({ items: [{ name: domain }] });
      if (path.endsWith('/expiring')) return Response.json({ items: [{ name: domain, expires_at: '2030-01-01T00:00:00Z' }] });
      const { names } = await req.json();
      return Response.json({ failed: 0, lines: names.reverse().map((name: string) => ({
        input: name, items: [{ name, status: 'free', source: name === domain ? 'live' : 'db',
          offer: { min_years: 1, price_micro_usd: 13250000, renew_price_micro_usd: 15000000 } }],
      })) });
    }, async call => {
      const { ranking } = await call(assess, pair);
      checkPair(ranking, 'rarist', 'unknown');
      const live = ranking.find((row: Row) => row.domain === domain);
      assert.equal(live.cheapestQuote.registrationCost, 13.25);
      assert.equal(live.cheapestQuote.renewalCost, 15);
      assert.equal(ranking.find((row: Row) => row.domain === 'sample.net').availability, null);
      assert.deepEqual((await call(discover, ideas)).results[0].suggestedBy, ['rarist']);
      const [listing] = (await call(resale, { query: 'sample', tlds: ['com'] })).listings;
      assert.deepEqual([listing.provider, listing.kind], ['rarist', 'expiring']);
    }, { RARIST_SUGGEST_MODE: mode });
    assert.equal(auth, 'Bearer fixture');
    assert.equal(paths[0], '/api/public/v1/lookup/bulk');
    assert.ok(paths.some(path => path.endsWith('/' + mode)));
  });
}

test('Register.ly passes only configured TLD spellings and an operator-provided token', async () => {
  let sent;
  await withProvider('register-ly', async req => {
    sent = [req.headers.get('token'), new URLSearchParams(await req.text()).get('tldsToInclude[]')];
    return Response.json([{ domainName: 'sample.ly', isAvailable: false, isRegistered: false, status: 'reserved' }]);
  }, async call => {
    const { comparison } = await call(compare, { domain: 'sample.ly' });
    assert.equal(comparison.status, 'reserved');
    assert.equal(comparison.availabilitySignals[0].source, 'register-ly');
    assert.equal((await call(compare, { domain })).comparison.status, 'unsupported');
  }, { REGISTERLY_TLDS: '.ly' });
  assert.deepEqual(sent, ['fixture', '.ly']);
});

for (const [id, site, prefix] of [['truehost', 'truehost.cloud', 'TRUEHOST'], ['truehost-ke', 'truehost.co.ke', 'TRUEHOST_KE']]) {
  test(`${id} groups suffixes, reads private PHP fields and honors account currency`, async () => {
    const requests: Request[] = [];
    let fields: Record<string, string> = {};
    const php = (s: string) => `s:${Buffer.byteLength(s)}:"${s}";`;
    const record = (name: string, available: boolean) =>
      `O:3:"Row":2:{${php('\0*\0domainName')}${php(name)}${php('isAvailable')}b:${+available};}`;
    const serialized = `a:2:{i:0;${record('sample.net', false)}i:1;${record(domain, true)}}`;
    await withProvider(id, async req => {
      requests.push(req);
      if (req.method === 'GET') return Response.json(['KES', 'USD'].map(currencyCode => ({
        currencyCode, tld: '.com', years: [1], registrationPrice: currencyCode === 'KES' ? '1200' : '10',
      })));
      fields = Object.fromEntries(new URLSearchParams(await req.text()));
      return id === 'truehost' ? new Response(serialized) : Response.json(serialized);
    }, async call => {
      const { ranking } = await call(assess, pair);
      checkPair(ranking, id);
      const quote = ranking.find((row: Row) => row.domain === domain).quotes[0];
      assert.deepEqual([quote.registrar, quote.currency, quote.registrationCost, quote.exact], [id, 'KES', 1200, false]);
    }, { [prefix + '_CURRENCY']: 'KES' });
    assert.equal(new URL(requests[0].url).hostname, site);
    assert.equal(requests[0].headers.get('username'), 'fixture');
    assert.equal(Buffer.from(requests[0].headers.get('token')!, 'base64').length, 64);
    assert.equal(fields['tldsToInclude[1]'], '.net');
    assert.equal(requests.length, 2);
  });
}

test('Truehost rejects references and redacts malformed payloads', async () => {
  await withProvider('truehost', () => new Response('a:1:{i:0;R:1;}private-data'), async call => {
    const { comparison } = await call(compare, { domain });
    assert.equal(comparison.status, 'failed');
    assert.doesNotMatch(JSON.stringify(comparison), /private-data/);
  });
});

// Synthetic international CheckIntlDomainNew fields from the 2018-08-08 reference.
// https://www.tencentcloud.com/document/api/242/54244
test('Tencent International signs with separate regional credentials and keeps unspecified currency unknown', async () => {
  let sent = false;
  await withProvider('tencent-intl', async req => {
    assert.equal(req.url, 'https://domain.intl.tencentcloudapi.com/');
    assert.equal(req.headers.get('x-tc-action'), 'CheckIntlDomainNew');
    assert.equal(req.headers.get('x-tc-version'), '2018-08-08');
    assert.equal(req.headers.get('x-tc-token'), null);
    assert.match(req.headers.get('authorization')!, /TC3-HMAC-SHA256 Credential=fixture\//);
    assert.deepEqual(await req.json(), { Domain: domain, Period: '1' });
    sent = true;
    return Response.json({ Response: { DomainName: domain, Period: 1, Available: true, Premium: true,
      RealPrice: 90, FeeRenew: 21, BlackWord: false } });
  }, async call => {
    const { comparison } = await call('compare_domain_prices', { domain });
    assert.equal(comparison.availabilitySignals[0].source, 'tencent-intl');
    assert.equal(comparison.quotes[0].registrar, 'tencent-intl');
    assert.equal(comparison.quotes[0].currency, 'UNKNOWN');
    assert.equal(comparison.quotes[0].registrationCost, 90);
    assert.equal(comparison.quotes[0].renewalCost, 21);
    assert.equal(comparison.cheapestQuote, null);
    assert.equal(comparison.consensusAvailable, null);
  }, { TENCENTCLOUD_TOKEN: 'separate-account' });
  assert.equal(sent, true);
});
