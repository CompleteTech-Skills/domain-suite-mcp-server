import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { DomainComparison } from '../src/types.js';
import { mockTcp } from './fixtures/eu-registry/mock.js';
import { withProvider } from './helpers.js';

// Synthetic response shapes from the per-operation manuals linked in docs/providers/locales.json.
// No live requests or credentials. Batch cases deliberately vary case, order, and completeness.
function signal(rows: DomainComparison[], domain: string, id: string) {
  const row = rows.find(x => x.domain === domain)!;
  const item = row.availabilitySignals.find(value => value.source === id)!;
  assert.ok(item, 'Missing expected provider attribution');
  return item;
}

const shortlist = { query: 'sample', domains: ['sample.com', 'second.com', 'omitted.com'] };
const sample = { domain: 'sample.com' };

test('TransIP v6 matches PHP query encoding, exact negatives, omissions and cent-based tariffs', async () => {
  const requests: Request[] = [];
  await withProvider('transip', req => {
    requests.push(req);
    return req.url.includes('/tlds/') ? Response.json({
      tld: { name: '.com', price: 399, recurringPrice: 749, registrationPeriodLength: 12, capabilities: ['canRegister'] },
    }) : Response.json({ availability: [
      { domainName: 'second.com', status: 'notfree' },
      { domainName: 'SAMPLE.COM.', status: 'free', actions: ['register'] },
    ] });
  }, async call => {
    const { ranking } = await call('assess_domain_candidates', shortlist);
    assert.equal(signal(ranking, 'sample.com', 'transip').available, null);
    assert.equal(signal(ranking, 'second.com', 'transip').status, 'registered');
    assert.equal(signal(ranking, 'omitted.com', 'transip').status, 'failed');
    const q = ranking[0].quotes[0];
    assert.deepEqual([q.registrar, q.currency, q.exact, q.registrationCost, q.renewalCost],
      ['transip', 'UNKNOWN', false, 3.99, 7.49]);
  });
  assert.equal(requests.length, 2);
  const url = new URL(requests[0].url);
  assert.equal(requests[0].headers.get('authorization'), 'Bearer fixture');
  assert.equal(url.pathname, '/v6/domain-availability');
  assert.equal(url.searchParams.get('domainNames[1]'), 'second.com');
  assert.equal(requests[1].url, 'https://api.transip.nl/v6/tlds/.com');
});

test('INWX isolates the session, distinguishes EPP from inconclusive checks and closes it', async () => {
  const actions: string[] = [];
  await withProvider('inwx', async req => {
    const { method, params } = await req.json();
    actions.push(method);
    assert.equal(req.url, 'https://api.domrobot.com/jsonrpc/');
    if (method === 'account.login') {
      assert.equal(params.pass, 'fixture');
      return Response.json({ code: 1000, resData: {} }, { headers: { 'set-cookie': 'id=fixture; Secure; HttpOnly' } });
    }
    assert.equal(req.headers.get('cookie'), 'id=fixture');
    if (method === 'account.logout') return Response.json({ code: 1000 });
    if (method === 'domain.getPrices') {
      assert.deepEqual(params.tld, ['com']);
      return Response.json({ code: 1000, resData: { price: [
        { tld: 'com', currency: 'EUR', createPrice: 12.99, renewalPrice: 13.99, createPeriod: 1 },
      ] } });
    }
    if (method === 'domain.getalldomainprices') {
      assert.deepEqual(params.domain, ['sample.com']);
      return Response.json({ code: 1000, resData: { domain: [
        { currency: 'EUR', regPriceWithVat: 40.5, renewalPriceWithVat: 33.6, period: '1Y', premium: true },
      ] } });
    }
    if (params.domain.length === 1) {
      return Response.json({ code: 1000, resData: { domain: [
        { domain: 'sample.com', avail: 1, checkmethod: 'EPP' },
      ] } });
    }
    assert.deepEqual(params.domain, shortlist.domains);
    return Response.json({ code: 1000, resData: { domain: [
      { domain: 'second.com', avail: -1 }, { domain: 'Sample.COM', avail: 1, checkmethod: 'EPP', price: 12.99 },
    ] } });
  }, async call => {
    const { ranking } = await call('assess_domain_candidates', shortlist);
    assert.equal(signal(ranking, 'sample.com', 'inwx').evidence, 'registry');
    assert.equal(signal(ranking, 'second.com', 'inwx').status, 'unknown');
    assert.equal(signal(ranking, 'omitted.com', 'inwx').status, 'failed');
    const quote = ranking.find((row: DomainComparison) => row.domain === sample.domain).quotes[0];
    assert.deepEqual([quote.registrar, quote.exact, quote.registrationCost], ['inwx', false, 12.99]);
    const { comparison } = await call('compare_domain_prices', sample);
    assert.equal(comparison.availabilitySignals[0].status, 'premium');
    const q = comparison.quotes[0];
    assert.deepEqual([q.registrar, q.exact, q.registrationCost, q.renewalTermCost], ['inwx', true, 40.5, 33.6]);
  });
  assert.deepEqual(actions, [
    'account.login', 'domain.check', 'domain.getPrices', 'account.logout',
    'account.login', 'domain.check', 'domain.getalldomainprices', 'account.logout',
  ]);
});

test('DonDominio limits checks to explicit names and filters bool-valued native suggestions', async () => {
  const actions: string[] = [];
  await withProvider('dondominio', async req => {
    const form = new URLSearchParams(await req.text());
    assert.equal(form.get('apiuser'), 'fixture');
    assert.equal(form.get('apipasswd'), 'fixture');
    const action = new URL(req.url).pathname.slice(1, -1);
    actions.push(action);
    if (action === 'domain/check') {
      assert.equal(form.get('domain'), sample.domain);
      return Response.json({ action, success: true, errorCode: 0, responseData: { domains: [
        { punycode: 'sample.com', available: true, premium: true, price: 49, currency: 'EUR' },
      ] } });
    }
    assert.equal(form.get('query'), 'coches');
    assert.equal(form.get('tlds'), 'net');
    return Response.json({ action, success: true, errorCode: 0, responseData: {
      suggests: { cochesonline: { net: true, dev: true }, cochesextra: { net: false } },
    } });
  }, async call => {
    const { comparison } = await call('compare_domain_prices', sample);
    assert.equal(signal([comparison], sample.domain, 'dondominio').status, 'premium');
    const q = comparison.quotes[0];
    assert.deepEqual([q.registrar, q.exact, q.currency, q.registrationCost], ['dondominio', true, 'EUR', 49]);
    const { results } = await call('discover_domain_options', {
      query: 'coches', tlds: ['net', 'dev'], maxBaseNames: 1, maxResults: 5, shareBrief: true,
    });
    assert.deepEqual(results.filter((x: any) => x.suggestedBy.includes('dondominio')).map((x: any) => x.domain),
      ['cochesonline.net']);
    await call('assess_domain_candidates', shortlist);
  });
  assert.deepEqual(actions, ['domain/check', 'tool/domainsuggests']);
});

test('Netim REST distinguishes premium, reserved, omitted, exact fees and TLD catalog', async () => {
  const paths: string[] = [];
  await withProvider('netim', req => {
    const path = new URL(req.url).pathname;
    paths.push(path);
    assert.equal(req.headers.get('authorization'), 'Bearer fixture');
    if (path.endsWith('price-list/')) return Response.json([{ tld: 'com', Fee4Registration: '8' }]);
    if (path.endsWith('price/')) return Response.json({
      FeeCurrency: 'EUR', Fee4Registration: '180', Fee4Renewal: '85', Fee4Transfer: '75', IsPremium: true,
    });
    return Response.json([
      ...(path.includes(';') ? [{ domain: 'second.com', result: 'AVAILABLE', reason: 'RESERVED' }] : []),
      { domain: 'sample.com', result: 'AVAILABLE', reason: 'PREMIUM' },
    ]);
  }, async call => {
    const { ranking } = await call('assess_domain_candidates', shortlist);
    assert.equal(signal(ranking, 'sample.com', 'netim').status, 'premium');
    assert.equal(signal(ranking, 'second.com', 'netim').status, 'reserved');
    assert.equal(signal(ranking, 'omitted.com', 'netim').status, 'failed');
    const { comparison } = await call('compare_domain_prices', sample);
    const [q] = comparison.quotes;
    const estimate = ranking.find((row: DomainComparison) => row.domain === 'second.com').quotes[0];
    assert.deepEqual([q.registrar, q.exact, q.currency, q.reportedAmount, q.renewalCost, q.transferCost],
      ['netim', true, 'EUR', 180, 85, 75]);
    assert.deepEqual([estimate.registrar, estimate.exact, estimate.reportedAmount], ['netim', false, 8]);
    assert.equal(comparison.cheapestQuote, null);
  });
  assert.equal(paths[0], '/3.0/domain/sample.com;second.com;omitted.com/check/');
});

test('Loopia XML-RPC uses ACE and rejects faults without exposing XML text', async () => {
  const bodies: string[] = [];
  await withProvider('loopia', async req => {
    bodies.push(await req.text());
    return new Response(bodies.length === 1
      ? '<methodResponse><params><param><value><string>DOMAIN_OCCUPIED</string></value></param></params></methodResponse>'
      : '<methodResponse><fault><value><string>private-reflection</string></value></fault></methodResponse>');
  }, async call => {
    const { comparison } = await call('compare_domain_prices', { domain: 'café.se' });
    assert.equal(signal([comparison], 'xn--caf-dma.se', 'loopia').status, 'unavailable');
    const out = await call('compare_domain_prices', sample);
    assert.equal(out.comparison.availabilitySignals[0].status, 'failed');
    assert.doesNotMatch(JSON.stringify(out), /private-reflection/);
  }, { LOOPIA_PASSWORD: 'A&B' });
  assert.match(bodies[0], /domainIsFree.*fixture.*A&amp;B.*xn--caf-dma\.se/);
});

test('Joker DMAPI parses a complete period without dividing into annual amounts', async () => {
  const actions: string[] = [];
  await withProvider('joker', req => {
    const url = new URL(req.url);
    actions.push(url.pathname);
    if (url.pathname.endsWith('/login')) {
      assert.equal(url.searchParams.get('api-key'), 'fixture');
      return new Response('Status-Code: 0\r\nAuth-SID: fixture\r\n');
    }
    assert.equal(url.searchParams.get('auth-sid'), 'fixture');
    if (url.pathname.endsWith('/logout')) return new Response('Status-Code: 0');
    assert.equal(url.searchParams.get('domain'), sample.domain);
    assert.equal(url.searchParams.get('check-price'), 'create');
    return new Response('Status-Code: 0\r\n\r\ndomain-status: premium\r\ndomain-price-create: 125 EUR 2y\r\n');
  }, async call => {
    const { comparison } = await call('compare_domain_prices', sample);
    assert.equal(signal([comparison], sample.domain, 'joker').status, 'premium');
    const q = comparison.quotes[0];
    assert.deepEqual([q.registrar, q.currency, q.exact, q.totalInitialCost, q.minimumRegistrationYears, q.registrationCost],
      ['joker', 'EUR', true, 125, 2, undefined]);
    assert.doesNotMatch(JSON.stringify(comparison), /fixture/);
  });
  assert.deepEqual(actions, ['/request/login', '/request/domain-check', '/request/logout']);
});

test('Joker daemon is separately pinned and cannot supply independent proof', async () => {
  const mock = mockTcp((host, port, query) => {
    assert.deepEqual([host, port, query], ['whois.joker.com', 4343, 'domain:sample.com']);
    return 'domain:sample.com free\r\n';
  });
  try {
    await withProvider('joker-das', () => assert.fail('No HTTP allowed'), async call => {
      const { comparison } = await call('compare_domain_prices', sample);
      const row = signal([comparison], sample.domain, 'joker-das');
      assert.deepEqual([row.status, row.available, row.upstream], ['available', null, 'joker']);
    });
  } finally { mock.restore(); }
});

test('Regery groups by suffix and keeps DNS results inconclusive even with premium fee', async () => {
  const batches: string[][] = [];
  await withProvider('regery', async req => {
    assert.equal(req.headers.get('authorization'), 'fixture:fixture');
    if (req.method === 'GET') {
      assert.equal(req.url, 'https://api.regery.com/v1/domains/sample.com/essential-premium-price');
      return Response.json([
        { scope: 'register', currency: 'EUR', price: 99 }, { scope: 'renew', currency: 'USD', price: 10 },
      ]);
    }
    const { domains } = await req.json();
    batches.push(domains);
    return Response.json(domains.map((domain: string) => ({
      domain, source: 'dns', result: 'available', premium: domains.length === 1,
    })).reverse());
  }, async call => {
    const { ranking } = await call('assess_domain_candidates', {
      query: 'sample', domains: ['sample.com', 'second.net', 'second.com'],
    });
    assert.equal(signal(ranking, 'sample.com', 'regery').evidence, 'dns');
    const { comparison } = await call('compare_domain_prices', sample);
    assert.equal(comparison.consensusAvailable, null);
    const q = comparison.quotes[0];
    assert.deepEqual([q.registrar, q.exact, q.currency, q.reportedAmount, q.renewalCost],
      ['regery', true, 'EUR', 99, undefined]);
  });
  assert.deepEqual(batches, [['sample.com', 'second.com'], ['second.net'], ['sample.com']]);
});

test('Internet.bs credentials in POST only and IDN Punycode matched', async () => {
  await withProvider('internetbs', async req => {
    const params = new URLSearchParams(await req.text());
    assert.equal(params.get('ApiKey'), 'fixture');
    assert.equal(params.get('Password'), 'fixture');
    if (req.url.endsWith('/Account/PriceList/Get')) {
      assert.equal(params.get('Currency'), 'USD');
      assert.equal(params.get('version'), '1');
      return new Response('status=SUCCESS\ncurrency=USD\nproduct_0_name=.com Domain\nproduct_0_price=11.75');
    }
    assert.equal(req.url, 'https://api.internet.bs/Domain/Check');
    assert.equal(params.get('Domain'), 'xn--caf-dma.com');
    return Response.json({ status: 'UNAVAILABLE', domain: 'café.com', punycode: 'xn--caf-dma.com' });
  }, async call => {
    const { comparison } = await call('compare_domain_prices', { domain: 'café.com' });
    assert.equal(signal([comparison], 'xn--caf-dma.com', 'internetbs').status, 'unavailable');
    const q = comparison.quotes[0];
    assert.deepEqual([q.registrar, q.exact, q.currency, q.registrationCost], ['internetbs', false, 'USD', 11.75]);
  });
});

test('Bestname checks status flags and rejects simulations', async () => {
  await withProvider('bestname', async req => {
    const data = await req.json();
    assert.equal(req.url, 'https://www.bestname.ua/api/check');
    assert.equal(data['api-key'], 'fixture');
    return Response.json({ success: true, simulation: data.domain === 'sample.com', available: true });
  }, async call => {
    const { ranking } = await call('assess_domain_candidates', { query: 'sample', domains: ['sample.com', 'sample.ua'] });
    assert.equal(signal(ranking, 'sample.com', 'bestname').status, 'failed');
    assert.equal(signal(ranking, 'sample.ua', 'bestname').status, 'available');
  });
});

test('Yöncü keeps public TLD prices separate from authenticated calculations', async () => {
  for (const token of [undefined, 'fixture']) {
    await withProvider('yoncu', async req => {
      if (req.url.endsWith('/price')) {
        assert.equal(req.headers.get('authorization'), 'Bearer fixture');
        assert.deepEqual(await req.json(), {
          ProductCode: 12, ProductFeatures: { alan_adi: 'sample.com', uzanti_id: 49, hizmet_suresi: 1 },
        });
        return Response.json([true, { currency: 'TRY', price: 99 }]);
      }
      assert.equal(req.headers.has('authorization'), false);
      if (req.url.endsWith('/tlds/com')) return Response.json([true, { tld: 'com', id: 49, currency: 'USD', register: 11 }]);
      assert.deepEqual(await req.json(), sample);
      return Response.json([true, { 'sample.com': { status: 1, message: 'AVAILABLE', register: { status: 1 } } }]);
    }, async call => {
      const { comparison } = await call('compare_domain_prices', sample);
      assert.equal(signal([comparison], 'sample.com', 'yoncu').status, 'available');
      const q = comparison.quotes[0];
      assert.deepEqual([q.registrar, q.exact, q.currency, q.reportedAmount],
        token ? ['yoncu', true, 'TRY', 99] : ['yoncu', false, 'USD', 11]);
    }, { YONCU_TOKEN: token });
  }
});

test('hosting.de distinguishes restricted and registered from partial responses', async () => {
  await withProvider('hosting-de', async req => {
    assert.deepEqual(await req.json(), { authToken: 'fixture', domainNames: shortlist.domains });
    assert.equal(req.url, 'https://secure.hosting.de/api/domain/v1/json/domainStatus');
    return Response.json({ status: 'success', responses: [
      { domainName: 'second.com', status: 'alreadyRegistered' },
      { domainName: 'sample.com', status: 'suffixCannotBeRegistered' },
    ] });
  }, async call => {
    const { ranking } = await call('assess_domain_candidates', shortlist);
    assert.equal(signal(ranking, 'second.com', 'hosting-de').status, 'registered');
    assert.equal(signal(ranking, 'sample.com', 'hosting-de').status, 'restricted');
    assert.equal(signal(ranking, 'omitted.com', 'hosting-de').status, 'failed');
  });
});

test('Domains.co.za handles legacy check return code and drops reseller account metadata', async () => {
  await withProvider('domains-za', req => {
    assert.equal(req.headers.get('authorization'), 'Bearer fixture');
    if (req.url.endsWith('/reseller/prices?format=tld')) {
      return Response.json({ intReturnCode: 1, arrPrices: { 'co.za': {
        registration: '82.50', renewal: '84', transfer: '12', currency: 'ZAR', optedOut: false,
      } } });
    }
    assert.equal(req.url, 'https://api.domains.co.za/api/domain/check?sld=sample&tld=co.za');
    return Response.json({ intReturnCode: 0, sld: 'sample', tld: 'co.za', isAvailable: 'true',
      isPremium: 'false', objReseller: { username: 'hidden-account' } });
  }, async call => {
    const out = await call('compare_domain_prices', { domain: 'sample.co.za' });
    assert.equal(signal([out.comparison], 'sample.co.za', 'domains-za').status, 'available');
    const q = out.comparison.quotes[0];
    assert.deepEqual([q.registrar, q.exact, q.currency, q.reportedAmount, q.renewalCost],
      ['domains-za', false, 'ZAR', 82.5, 84]);
    assert.doesNotMatch(JSON.stringify(out), /hidden-account/);
  });
});

test('NEUBOX groups by base name and rejects contradictory suffixes in the documented example', async () => {
  await withProvider('neubox', async req => {
    assert.equal(req.headers.get('neubox-api-key'), 'fixture');
    assert.equal(req.headers.get('neubox-api-secret'), 'fixture');
    assert.equal(req.headers.get('neubox-user-email'), Buffer.from('fixture').toString('base64'));
    assert.deepEqual(await req.json(), { domain: 'sample.com', tlds: ['com', 'mx', 'net'] });
    return Response.json({ result: 'success', response: {
      search: 'sample.com', sld: 'sample', tld: 'com', available: ['net', 'mx'], unavailable: ['mx', 'com'],
    } });
  }, async call => {
    const { ranking } = await call('assess_domain_candidates', {
      query: 'sample', domains: ['sample.com', 'sample.mx', 'sample.net'],
    });
    assert.equal(signal(ranking, 'sample.com', 'neubox').status, 'unavailable');
    assert.equal(signal(ranking, 'sample.mx', 'neubox').status, 'failed');
    assert.equal(signal(ranking, 'sample.net', 'neubox').status, 'available');
  });
});

test('Domainbox uses literal SOAP 1.2, keeps nondefinitive checks unknown and separates premium inventory', async () => {
  function soap(action: string, content: string) {
    return new Response(
      '<soap:Envelope xmlns:soap="http://www.w3.org/2003/05/soap-envelope"><soap:Body>' +
      `<${action}Response xmlns="https://live.domainbox.net/"><${action}Result><ResultCode>100</ResultCode>` +
      content + `</${action}Result></${action}Response></soap:Body></soap:Envelope>`);
  }
  const seen: string[] = [];
  await withProvider('domainbox', async req => {
    assert.equal(req.url, 'https://live.domainbox.net/DomainboxAPI.asmx');
    const raw = await req.text();
    assert.match(raw, /<Password>fixture&amp;xml<\/Password>/);
    assert.match(req.headers.get('content-type')!, /^application\/soap\+xml/);
    if (raw.includes('<CheckDomains ')) {
      seen.push('checks');
      assert.match(raw, /<Type>REGISTER<\/Type><Method>FULL<\/Method>/);
      const domains = [...raw.matchAll(/<DomainName>([^<]+)<\/DomainName>/g)].map(m => m[1]);
      return soap('CheckDomains', '<CheckDomainsResult>' + domains.reverse().map(domain =>
        `<CheckDomainResult><ResultCode>100</ResultCode><DomainName>${domain}</DomainName>` +
        `<Available>true</Available><Definitive>${domain !== 'second.com'}</Definitive>` +
        '<Price>19</Price><Currency>GBP</Currency><Period>1</Period></CheckDomainResult>').join('') +
        '</CheckDomainsResult>');
    }
    assert.match(raw, /<CheckDomainAvailabilityPlus /);
    if (raw.includes('<PremiumDomains><Include>true')) {
      seen.push('resale');
      assert.match(raw, /<DomainName>sample\.net<\/DomainName><TLDs>\.net<\/TLDs>/);
      return soap('CheckDomainAvailabilityPlus', '<PremiumDomains><ResultCode>100</ResultCode><Domains>' +
        '<PremiumDomainResult><DomainName>samplelisted.net</DomainName><Price>1000</Price>' +
        '<FastTransfer>true</FastTransfer></PremiumDomainResult></Domains></PremiumDomains>');
    }
    seen.push('suggestions');
    assert.match(raw, /<TLDs>\.com<\/TLDs>/);
    assert.match(raw, /<NameSuggestions><Include>true/);
    return soap('CheckDomainAvailabilityPlus', '<NameSuggestions><ResultCode>100</ResultCode><Domains>' +
      '<DomainAvailabilityResult><ResultCode>100</ResultCode><DomainName>sampleplus.com</DomainName>' +
      '</DomainAvailabilityResult></Domains></NameSuggestions>');
  }, async call => {
    const { ranking } = await call('assess_domain_candidates', shortlist);
    assert.equal(signal(ranking, 'second.com', 'domainbox').status, 'unknown');
    assert.equal(signal(ranking, 'sample.com', 'domainbox').status, 'available');
    const q = ranking.find((row: DomainComparison) => row.domain === 'sample.com').quotes[0];
    assert.deepEqual([q.registrar, q.exact, q.reportedAmount, q.currency], ['domainbox', true, 19, 'GBP']);
    const { results } = await call('discover_domain_options', {
      query: 'sample', tlds: ['com'], shareBrief: true, maxBaseNames: 1, maxResults: 4,
    });
    assert.deepEqual(results.find((row: DomainComparison) => row.domain === 'sampleplus.com').suggestedBy, ['domainbox']);
    const { listings } = await call('search_domain_listings', { query: 'sample.net' });
    assert.deepEqual([listings[0].domain, listings[0].provider, listings[0].price, listings[0].currency],
      ['samplelisted.net', 'domainbox', 1000, 'UNKNOWN']);
  }, { DOMAINBOX_PASSWORD: 'fixture&xml' });
  assert.deepEqual(seen, ['checks', 'suggestions', 'checks', 'resale']);
});
