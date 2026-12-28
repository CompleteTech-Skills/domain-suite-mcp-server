import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import https from 'node:https';
import { PassThrough, Readable } from 'node:stream';
import { test } from 'node:test';
import { withProvider } from './helpers.js';

// Synthetic data using the published OpusDNS OpenAPI, Regtons WSDL,
// R01 partner SOAP manual and REST examples linked in docs/providers/icann-or.json.
const sample = 'sample.com';
const quoted = 'northern.com';
const domains = [sample, quoted, 'omitted.com'];
const amount = { currency: 'EUR', amount: '60', period: { value: 1, unit: 'y' } };

test('OpusDNS real-time bulk checks preserve premium action fees and reject mismatches', async () => {
  let request: Request;
  await withProvider('opusdns', async req => {
    request = req;
    return Response.json({ results: [
      { domain: quoted, domain_ace: quoted, available: true, reason: null, is_premium: true,
        premium_pricing: { prices: [
          { action: 'create', price: '125.75', currency: 'EUR' }, { action: 'renew', price: '20.00', currency: 'CAD' },
          { action: 'transfer', price: '8.00', currency: 'EUR' },
        ] } },
      { domain: sample, domain_ace: 'SAMPLE.COM.', available: false, reason: 'Domain exists' },
      { domain: 'different.com', domain_ace: 'omitted.com', available: true, reason: null },
    ] });
  }, async call => {
    const { ranking } = await call('assess_domain_candidates', { domains, query: 'north' });
    const rows = Object.fromEntries(ranking.map((row: any) => [row.domain, row]));
    assert.equal(rows[sample].availability, false);
    assert.equal(rows['omitted.com'].availabilitySignals[0].status, 'failed');
    assert.equal(rows[quoted].availabilitySignals[0].source, 'opusdns');
    assert.equal(rows[quoted].availability, true);
    const quote = rows[quoted].quotes[0];
    assert.deepEqual([quote.registrar, quote.exact, quote.currency, quote.reportedAmount, quote.transferCost, quote.renewalTermCost],
      ['opusdns', true, 'EUR', 125.75, 8, undefined]);
    assert.equal(rows[quoted].cheapestQuote, null);
  });
  assert.deepEqual(new URL(request!.url).searchParams.getAll('domains'), domains);
  assert.equal(request!.headers.get('X-Api-Key'), 'fixture');
});

test('OpusDNS separates keyword results from registry checks and Fruits resale', async () => {
  const calls: URL[] = [];
  await withProvider('opusdns', async req => {
    const url = new URL(req.url);
    calls.push(url);
    if (url.pathname === '/v1/domains/check') return Response.json({
      results: url.searchParams.getAll('domains').map(domain => ({
        domain, domain_ace: domain, available: domain !== quoted, reason: domain === quoted ? 'Reserved' : null,
      })),
    });
    return Response.json({ results: [
      { domain: url.searchParams.get('query') === sample ? sample : quoted, available: true, premium: false, price: amount },
      { domain: 'retail.com', available: false, premium: false, price: amount, marketplace: { name: 'fruits' } },
    ] });
  }, async call => {
    const { results } = await call('discover_domain_options', {
      query: 'north', tlds: ['com'], includeUnavailable: true, maxBaseNames: 3, maxResults: 10,
    });
    const entry = results.find((row: any) => row.domain === quoted);
    assert.deepEqual(entry.suggestedBy, ['opusdns']);
    assert.equal(entry.status, 'reserved');
    assert.equal(results.some((row: any) => row.domain === 'retail.com'), false);
    const { listings } = await call('search_domain_listings', { query: 'retail', tlds: ['com'] });
    assert.deepEqual(listings.map((row: any) => [row.provider, row.upstream, row.domain, row.price, row.currency]),
      [['opusdns', 'fruits', 'retail.com', 60, 'EUR']]);
    const { comparison } = await call('compare_domain_prices', { domain: sample });
    assert.equal(comparison.quotes[0].registrationCost, 60);
    assert.equal(comparison.consensusAvailable, true);
  });
  assert.ok(calls.some(url => url.pathname === '/v1/domain-search/suggest' &&
    url.searchParams.get('marketplaces') === 'fruits' && url.searchParams.get('tlds') === 'com'));
});

test('OpusDNS contradictory exact checks stay unknown and do not borrow a price', async () => {
  await withProvider('opusdns', req => {
    if (new URL(req.url).pathname.endsWith('/check')) return Response.json({
      results: [{ domain: sample, domain_ace: sample, available: true, reason: null }],
    });
    return Response.json({ results: [{ domain: sample, available: false, premium: false, price: amount }] });
  }, async call => {
    const { comparison } = await call('compare_domain_prices', { domain: sample });
    assert.equal(comparison.consensusAvailable, null);
    assert.equal(comparison.status, 'unknown');
    assert.match(comparison.availabilitySignals[0].note, /Conflicting/);
    assert.deepEqual(comparison.quotes, []);
  });
});

test('ConnectReseller bulk and keyword calls stay separate from TLD pricing', async () => {
  const requests: URL[] = [];
  await withProvider('connectreseller', async req => {
    const url = new URL(req.url);
    requests.push(url);
    if (url.pathname.endsWith('/domainSuggestion')) return Response.json({
      responseMsg: { registryDomainSuggestionList: [{ domainName: quoted, price: 12 }] },
    });
    if (url.pathname.endsWith('/tldsync/')) return Response.json({
      responseMsg: { tld: 'com', minPeriod: 1, registrationPrice: '19', renewalPrice: 22, currencyCode: 'CAD' },
    });
    return Response.json({ responseMsg: { statusCode: 200 }, responseData: [
      { websiteName: quoted, available: true, domainType: 'Standard', 'registration fees': '7' },
      { websiteName: sample, available: false, domainType: '-' },
    ] });
  }, async call => {
    const { ranking } = await call('assess_domain_candidates', { query: 'north', domains });
    const named = (name: string) => ranking.find((row: any) => row.domain === name);
    assert.equal(named(quoted).availability, null);
    assert.equal(named(quoted).availabilitySignals[0].source, 'connectreseller');
    assert.deepEqual([named(quoted).quotes[0].currency, named(quoted).quotes[0].reportedAmount], ['UNKNOWN', 7]);
    const estimate = named(sample).quotes[0];
    assert.deepEqual([estimate.registrar, estimate.exact, estimate.registrationCost, estimate.currency],
      ['connectreseller', false, 19, 'CAD']);
    assert.equal(named('omitted.com').availabilitySignals[0].status, 'failed');
    const { results } = await call('discover_domain_options', { query: 'north', tlds: ['com'], maxResults: 10 });
    assert.deepEqual(results.find((row: any) => row.domain === quoted).suggestedBy, ['connectreseller']);
  });
  assert.equal(requests[0].searchParams.get('websiteNames'), domains.join(','));
  assert.ok(requests.every(url => url.searchParams.get('APIKey') === 'fixture'));
  assert.ok(requests.some(url => url.searchParams.get('keyword') === 'north'));
});

test('OnlineNIC sends only a check token and keeps unlabelled prices out of USD comparisons', async () => {
  let body: URLSearchParams;
  let request: Request;
  await withProvider('onlinenic', async req => {
    request = req;
    body = new URLSearchParams(await req.text());
    return Response.json({ code: 1000, data: { domain: sample, avail: 1, premium: false, op: '1', prices: { 1: 13.05 } } });
  }, async call => {
    const { comparison } = await call('compare_domain_prices', { domain: sample });
    const q = comparison.quotes[0];
    assert.deepEqual([comparison.availabilitySignals[0].source, q.exact, q.currency, q.registrationCost],
      ['onlinenic', true, 'UNKNOWN', 13.05]);
    assert.equal(comparison.cheapestQuote, null);
  });
  assert.equal(request!.method, 'POST');
  assert.equal(new URL(request!.url).searchParams.get('command'), 'checkDomain');
  const md5 = (value: string) => createHash('md5').update(value).digest('hex');
  assert.equal(body!.get('token'), md5('fixture' + md5('fixture') + body!.get('timestamp') + 'checkDomain'));
  assert.equal(body!.get('domain'), sample);
  assert.equal(body!.has('password'), false);
});

const envelope = (result: string) => new Response('<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/">' +
  '<s:Body>' + result + '</s:Body></s:Envelope>', { headers: { 'content-type': 'text/xml' } });

test('Regtons WSDL SOAP checks bind names, trustee totals and account estimates', async () => {
  const requests: { url: string; operation: string; body: string }[] = [];
  await withProvider('regtons', async req => {
    const operation = req.headers.get('SOAPAction')!.split('#').at(-1)!.replace('"', '');
    const body = await req.text();
    requests.push({ url: req.url, operation, body });
    const name = body.includes(sample) ? sample : quoted;
    const data = operation === 'Login' ? '<ssid>local</ssid>' : operation === 'Prices'
      ? '<tld>com</tld><minyear>1</minyear><prices><type>register</type><value>340</value></prices>'
      : name === quoted ? '<name>northern.com</name><avail>1</avail><price><currency>CZK</currency><amount>342</amount>' +
        '<amount_with_trustee>355</amount_with_trustee><premium>1</premium></price>' : '<name>sample.com</name><avail>0</avail>';
    return envelope('<r:' + operation + '_Container xmlns:r="http://regtons.com/types"><response><status>ok</status><data>' +
      data + '</data></response></r:' + operation + '_Container>');
  }, async call => {
    const { comparison } = await call('compare_domain_prices', { domain: quoted });
    const q = comparison.quotes[0];
    assert.equal(comparison.availabilitySignals[0].source, 'regtons');
    assert.deepEqual([q.registrar, q.reportedAmount, q.premium, q.exact, q.currency], ['regtons', 355, true, true, 'CZK']);
    const response = await call('compare_domain_prices', { domain: sample });
    const estimate = response.comparison.quotes[0];
    assert.deepEqual([estimate.registrar, estimate.registrationCost, estimate.exact], ['regtons', 340, false]);
  }, { REGTONS_PASSWORD: 'a<b&c' });
  assert.match(requests[0].body, /a&lt;b&amp;c/);
  assert.ok(requests[1].body.includes('<ssid>local</ssid><domain>northern.com</domain>'));
  assert.ok(requests.every(req => req.url === 'https://regtons.com/soap/cmd.php?soap_format=1'));
});

test('R01 SOAP session closes on successful checks, auction search and SOAP faults', async () => {
  const calls: string[] = [];
  const cookies: (string | null)[] = [];
  await withProvider('r01', async req => {
    const operation = req.headers.get('SOAPAction')!.split('#').at(-1)!.replace('"', '');
    cookies.push(req.headers.get('cookie'));
    calls.push(operation);
    if ((await req.text()).includes(quoted)) return envelope('<s:Fault><faultstring>private</faultstring></s:Fault>');
    const status = operation === 'logIn' ? 'RETURNING_SESSION_NAME' : operation === 'checkDomainAvailable'
      ? 'RESERVED_DOMAIN_NAME' : 'RETURNING_DOMAIN_LIST';
    const values = operation === 'getAuctionDomains'
      ? '<data><au_domainarray><item><name>sample.ru</name><price>15</price><next_bid>20</next_bid>' +
        '<currency>RUB</currency></item></au_domainarray></data>' : '<available>0</available>';
    return envelope('<r:' + operation + 'Response xmlns:r="urn:RegbaseSoapInterface"><return>' +
      '<status><code>1</code><name>' + status + '</name><message>local</message></status>' + values +
      '</return></r:' + operation + 'Response>');
  }, async call => {
    const { comparison } = await call('compare_domain_prices', { domain: sample });
    assert.equal(comparison.availabilitySignals[0].source, 'r01');
    assert.equal(comparison.status, 'reserved');
    const { listings } = await call('search_domain_listings', { query: 'sample', tlds: ['ru'] });
    assert.deepEqual(listings.map((l: any) => [l.provider, l.domain, l.currency, l.nextBid]), [['r01', 'sample.ru', 'RUB', 20]]);
    const failed = await call('compare_domain_prices', { domain: quoted });
    assert.equal(failed.comparison.status, 'failed');
    assert.doesNotMatch(JSON.stringify(failed), /private|SOAPClient/);
  });
  assert.deepEqual(calls, ['logIn', 'checkDomainAvailable', 'logOut', 'logIn', 'getAuctionDomains', 'logOut',
    'logIn', 'checkDomainAvailable', 'logOut']);
  assert.deepEqual(cookies.slice(0, 3), [null, 'SOAPClient=local', 'SOAPClient=local']);
});

test('PlanetHoster v4 sends required GET body, separate credentials and one-year premium fields', async t => {
  let wire: any;
  t.mock.method(https, 'request', (url: string, options: unknown, respond: (response: Readable) => void) => {
    const request = new PassThrough();
    wire = { url, options, body: '' };
    request.on('data', data => { wire.body += data; });
    request.on('finish', () => respond(Object.assign(Readable.from([JSON.stringify({
      available: true, is_premium: true, premium_register_price: 110, premium_renew_price: 115,
    })]), { statusCode: 200 })));
    return request;
  });
  await withProvider('planethoster', () => { throw new Error('unexpected fetch'); }, async call => {
    const { comparison } = await call('compare_domain_prices', { domain: 'sample.co.uk' });
    const quote = comparison.quotes[0];
    assert.equal(comparison.availabilitySignals[0].source, 'planethoster');
    assert.deepEqual([quote.registrar, quote.currency, quote.registrationCost, quote.renewalCost], ['planethoster', 'USD', 110, 115]);
  });
  assert.equal(wire.url, 'https://api.planethoster.net/v4/domain/availability');
  assert.equal(wire.options.method, 'GET');
  assert.equal(wire.options.headers['X-API-KEY'], 'fixture');
  assert.deepEqual(JSON.parse(wire.body), { sld: 'sample', tld: 'co.uk' });
});

test('Registrar RDAP accepts one pinned IANA ID and only explicit single-name queries', async () => {
  // Synthetic RFC 9083 responses and operator URL examples linked in the
  // registrar-rdap catalog entry. An absent object at a registrar is ambiguous.
  for (const [id, host, path, restricted] of [
    ['13', 'webcentralgroup.rdap.tucows.com', '/domain/sample.com'],
    ['48', 'enom.rdap.tucows.com', '/domain/sample.com'],
    ['65', 'domainpeople.rdap.tucows.com', '/domain/sample.com'],
    ['69', 'opensrs.rdap.tucows.com', '/domain/sample.com'],
    ['79', 'easyspace.rdap.tucows.com', '/domain/sample.com'],
    ['431', 'dreamhost.rdap.tucows.com', '/domain/sample.com'],
    ['469', 'easydns.rdap.tucows.com', '/domain/sample.com'],
    ['604', 'iregister.rdap.tucows.com', '/domain/sample.com'],
    ['1375', 'registerca.rdap.tucows.com', '/domain/sample.com'],
    ['1424', 'interplanet.rdap.tucows.com', '/domain/sample.com'],
    ['1591', 'promopeople.rdap.tucows.com', '/domain/sample.com'],
    ['1727', 'papaki.rdap.tucows.com', '/domain/sample.com'],
    ['1750', 'authenticweb.rdap.tucows.com', '/domain/sample.com'],
    ['78', 'rdap.psi.jp', '/domain/sample.com', true],
    ['99', 'www.pairdomains.com', '/rdap/domain/sample.com'],
    ['128', 'rdap.domainregistry.com', '/domain/sample.com'],
    ['226', 'rdap.telekom-registrar.de', '/rdap/domain/sample.com', true],
    ['896', 'whois-rdap.aruba.it', '/rdap/domain/sample.com'],
    ['3785', 'rdap.domain.cam', '/domain/sample.cam', true],
    ['3866', 'rdap.active.domains', '/domain/sample.xn--p1ai', true],
    ['3870', 'rdap.dotwee.com', '/domain/sample.org'],
    ['3951', 'wedominios.webempresa.eu', '/rdap/domain/sample.com'],
    ['4159', 'rdap.vezra.com', '/v1/domain/sample.com'],
    ['4314', 'rdap.namefort.com', '/domain/sample.com'],
    ['4315', 'rdap.nametrust.com', '/domain/sample.com'],
    ['4551', 'rdap.greenmark.it', '/domain/sample.store', true],
    ['4563', 'rdap.bestcerts.com', '/rdap/sample.com'],
  ] as const) {
    const domain = path.split('/').at(-1)!;
    const requests: string[] = [];
    const contact = 'rdap-operator@example.org';
    let userAgent: string | null = null;
    await withProvider('registrar-rdap', async req => {
      requests.push(req.url);
      userAgent = req.headers.get('user-agent');
      return id !== '226' ? Response.json({ objectClassName: 'domain', ldhName: domain })
        : Response.json({ errorCode: 404 }, { status: 404 });
    }, async call => {
      await call('discover_domain_options', { query: 'north' });
      await call('assess_domain_candidates', { domains, query: 'north' });
      if (restricted) await call('compare_domain_prices', { domain: 'sample.ai' });
      assert.deepEqual(requests, []);
      const { comparison } = await call('compare_domain_prices', { domain });
      assert.equal(JSON.stringify(comparison).includes(contact), false);
      assert.equal(comparison.consensusAvailable, id === '226' ? null : false);
      const signal = comparison.availabilitySignals[0];
      assert.deepEqual([signal.source, signal.evidence, signal.upstream], ['registrar-rdap', 'rdap', host]);
      await call('compare_domain_prices', { domain: quoted });
    }, { REGISTRAR_RDAP_IANA_ID: id, REGISTRAR_RDAP_CONTACT: contact });
    assert.equal(String(userAgent).includes(contact), id === '4315');
    assert.deepEqual(requests, ['https://' + host + path]);
  }
  let requests = 0;
  await withProvider('registrar-rdap', () => { requests++; return new Response(); }, async call => {
    const { comparison } = await call('compare_domain_prices', { domain: sample });
    assert.equal(comparison.status, 'unsupported');
  }, { REGISTRAR_RDAP_IANA_ID: 'https://invalid.example/' });
  assert.equal(requests, 0);
});

test('Nametrust RDAP requires a contact email in the client identification', async () => {
  for (const contact of [undefined, 'bad address', 'test@example.org\r\nInjected: contact@example.org']) {
    let requests = 0;
    await withProvider('registrar-rdap', () => { requests++; return new Response(); }, async call => {
      const { comparison } = await call('compare_domain_prices', { domain: sample });
      assert.equal(comparison.status, 'failed');
      assert.equal(requests, 0);
    }, { REGISTRAR_RDAP_IANA_ID: '4315', REGISTRAR_RDAP_CONTACT: contact });
  }
});

test('Regway uses its reseller account and attributes verification to LogicBoxes', async () => {
  const urls: URL[] = [];
  await withProvider('regway', req => {
    const url = new URL(req.url);
    urls.push(url);
    if (url.pathname.endsWith('/suggest-names.json')) return Response.json({ [quoted]: 'available' });
    if (url.pathname.endsWith('/premium/available.json')) return Response.json({ 'northsale.com': '350' });
    if (url.pathname.endsWith('/reseller-cost-price.json')) return Response.json({
      domcno: { addnewdomain: { 1: '18' } },
    });
    return Response.json({
      [quoted]: { status: 'available', costHash: { create: 250, sellingCurrencySymbol: 'CAD' } },
      [sample]: { status: 'regthroughus' },
    });
  }, async call => {
    const { ranking } = await call('assess_domain_candidates', { query: 'north', domains });
    const named = (name: string) => ranking.find((row: any) => row.domain === name);
    const signal = named(quoted).availabilitySignals[0];
    assert.deepEqual([signal.source, signal.upstream, signal.status], ['regway', 'logicboxes', 'premium']);
    const actual = named(quoted).quotes[0];
    assert.deepEqual([actual.registrar, actual.exact, actual.currency, actual.reportedAmount], ['regway', true, 'CAD', 250]);
    const estimated = named(sample).quotes[0];
    assert.deepEqual([estimated.registrar, estimated.exact, estimated.registrationCost], ['regway', false, 18]);
    assert.equal(named('omitted.com').availabilitySignals[0].status, 'failed');
    const { results } = await call('discover_domain_options', { query: 'north', tlds: ['com'], maxResults: 10 });
    assert.deepEqual(results.find((row: any) => row.domain === quoted).suggestedBy, ['regway']);
    const { listings } = await call('search_domain_listings', { query: 'north', tlds: ['com'] });
    assert.deepEqual(listings.map((l: any) => [l.provider, l.domain, l.price, l.currency]),
      [['regway', 'northsale.com', 350, 'UNKNOWN']]);
  });
  assert.equal(urls[0].host, 'domaincheck.httpapi.com');
  assert.deepEqual(urls[0].searchParams.getAll('domain-name'), ['sample', 'northern', 'omitted']);
  assert.ok(urls.every(url => url.searchParams.get('auth-userid') === 'fixture' &&
    url.searchParams.get('api-key') === 'fixture'));
});
