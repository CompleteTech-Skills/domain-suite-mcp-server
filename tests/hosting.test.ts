// Synthetic contract examples based on the vendor schemas and SDKs linked in
// docs/providers/hosting.json. Every outbound operation is intercepted here.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { providers } from '../src/providers/hosting.js';
import { withProvider } from './helpers.js';
import { mockMcp } from './fixtures/mcp/mock.js';

const brief = { query: 'sample lab', tlds: ['com'], maxResults: 3, maxBaseNames: 1, includeUnavailable: true };
const idea = 'sampleplus.com';
const name = 'sample.com';
function suggestion(output: any, id: string) {
  const match = output.results.find((row: any) => row.domain === idea);
  assert.deepEqual(match?.suggestedBy, [id]);
  return match;
}
function signal(output: any, id: string, state: string) {
  assert.equal(output.availabilitySignals[0]?.source, id);
  assert.equal(output.availabilitySignals[0]?.status, state);
}
function quote(output: any, id: string, exact: boolean) {
  const price = output.quotes.find((q: any) => q.registrar === id);
  assert.equal(price?.exact, exact);
  return price;
}

test('Hostinger groups one SLD across extensions, skips alternatives and preserves catalog cents', async () => {
  const requests: Request[] = [];
  await withProvider('hostinger', async req => {
    requests.push(req.clone());
    if (req.method === 'GET') return Response.json([
      { name: '.COMPANY', category: 'DOMAIN', prices: [] },
      { name: '.COM domain', category: 'DOMAIN', prices: [
        { period: 2, period_unit: 'year', currency: 'EUR', price: 3000, first_period_price: 1350 },
        { period: 1, period_unit: 'year', currency: 'EUR', price: 1500, first_period_price: 899 },
      ] },
    ]);
    const body = await req.json();
    if (req.url.endsWith('alternatives-from-description')) return Response.json([idea, 'out.org']);
    if (req.url.endsWith('alternatives-from-domain')) return Response.json([idea]);
    if (body.domain !== 'sample') return Response.json([{ domain: body.domain + '.com', is_available: true }]);
    return Response.json([
      { domain: 'sample.net', is_available: false },
      { domain: 'SAMPLE.COM.', is_available: true, is_premium: true },
      { domain: 'sample.org', is_available: true, is_alternative: true },
      { domain: 'sample.co', is_available: 'true' },
      { domain: 'sample.fr', is_available: true, restriction: 'Not for everyone' },
    ]);
  }, async call => {
    const domains = [name, 'sample.net', 'sample.org', 'sample.co', 'sample.fr'];
    const { ranking } = await call('assess_domain_candidates', { domains, query: 'sample' });
    const get = (domain: string) => ranking.find((x: any) => x.domain === domain);
    signal(get(name), 'hostinger', 'premium');
    assert.equal(get(name).availability, null);
    signal(get('sample.net'), 'hostinger', 'unavailable');
    signal(get('sample.org'), 'hostinger', 'failed');
    signal(get('sample.co'), 'hostinger', 'failed');
    signal(get('sample.fr'), 'hostinger', 'restricted');
    assert.deepEqual(get(name).quotes, []);
    const checks = requests.filter(r => r.method === 'POST');
    assert.equal(checks.length, 1);
    assert.equal(checks[0].url, 'https://developers.hostinger.com/api/domains/v1/availability');
    assert.deepEqual(await checks[0].json(), { domain: 'sample', tlds: ['com', 'net', 'org', 'co', 'fr'], with_alternatives: false });
    for (const query of [brief.query, 'plain']) {
      const row = suggestion(await call('discover_domain_options', { ...brief, query }), 'hostinger');
      const price = quote(row, 'hostinger', false);
      assert.equal(price.currency, 'EUR');
      assert.equal(price.registrationCost, 8.99);
      assert.equal(price.renewalCost, 15);
    }
    assert.ok(requests.every(req => req.headers.get('authorization') === 'Bearer fixture'));
    assert.ok(requests.some(r => r.url.endsWith('billing/v1/catalog?category=DOMAIN&name=.COM*')));
    const prompts = requests.filter(req => req.url.includes('alternatives-'));
    assert.deepEqual(await prompts[0].json(), { description: brief.query, limit: 3 });
    assert.deepEqual(await prompts[1].json(), { domain: 'plain', limit: 3 });
  });
});

test('Wix V2 includes account auth, repeats tlds and checks the suggested premium domain', async () => {
  const sent: Request[] = [];
  await withProvider('wix', req => {
    sent.push(req);
    const url = new URL(req.url);
    if (url.pathname.endsWith('suggest-domains')) return Response.json({ suggestions: [{ domain: idea }] });
    return Response.json({ availability: { domain: url.searchParams.get('domain'), available: true, premium: true } });
  }, async call => {
    const row = suggestion(await call('discover_domain_options', { ...brief, tlds: ['com', 'net'] }), 'wix');
    signal(row, 'wix', 'premium');
    assert.equal(row.availability, null);
    assert.equal(sent[0].url, 'https://www.wixapis.com/domain-search/v2/suggest-domains?query=sample+lab&paging.limit=3&tlds=com&tlds=net');
    assert.ok(sent.some(req => req.url.endsWith('/check-domain-availability?domain=' + idea)));
    assert.ok(sent.every(req => req.headers.get('authorization') === 'fixture' &&
      req.headers.get('wix-account-id') === 'fixture'));
  });
});

test('Squarespace only checks explicit names, handles trademark restrictions and annual reseller plans', async () => {
  const sent: Request[] = [];
  await withProvider('squarespace', req => {
    sent.push(req);
    if (req.url.includes('/suggestions?')) return Response.json({ suggestions: [idea] });
    if (req.url.includes('/pricing?')) return Response.json({ pricing: [
      { productName: '.com', productType: 'DOMAIN', frequency: 'ANNUALLY', price: 11, currency: 'USD' },
    ] });
    return Response.json({ domainName: idea, availability: 'AVAILABLE', claimKey: 'private-claim' });
  }, async call => {
    const row = suggestion(await call('discover_domain_options', brief), 'squarespace');
    assert.deepEqual(row.availabilitySignals, []);
    assert.equal(quote(row, 'squarespace', false).registrationCost, 11);
    assert.equal(sent[0].url, 'https://api.squarespace.com/reseller/v1/domains/suggestions?searchQuery=sample+lab&tlds=com');
    assert.ok(!sent.some(req => req.url.includes('/availability?')));
    const { comparison } = await call('compare_domain_prices', { domain: idea });
    signal(comparison, 'squarespace', 'restricted');
    assert.ok(!JSON.stringify(comparison).includes('private-claim'));
    assert.ok(sent.some(req => req.url.endsWith('/availability?domainName=' + idea)));
    assert.ok(sent.every(req => req.headers.get('authorization') === 'Bearer fixture' && req.headers.has('user-agent')));
  });
});

test('WHMCS uses only the operator endpoint, discards WHOIS text and preserves configured currency', async () => {
  const calls: URLSearchParams[] = [];
  const endpoint = 'https://example.org/portal/includes/api.php';
  await withProvider('whmcs', async req => {
    if (req.url !== endpoint || req.method !== 'POST') return new Response(null, { status: 403 });
    const params = new URLSearchParams(await req.text());
    calls.push(params);
    return Response.json(params.get('action') === 'DomainWhois'
      ? { result: 'success', status: 'available', whois: 'private-text' }
      : { result: 'success', currency: { code: 'CAD' }, pricing: { com: {
        tld: 'com', register: { 1: '14.99' }, renew: { 1: '15.99' }, transfer: { 1: '9.00' },
      } } });
  }, async call => {
    const { comparison } = await call('compare_domain_prices', { domain: name });
    signal(comparison, 'whmcs', 'unknown');
    const price = quote(comparison, 'whmcs', false);
    assert.equal(price.currency, 'CAD');
    assert.equal(price.registrationCost, 14.99);
    assert.equal(price.renewalCost, 15.99);
    assert.equal(price.transferCost, 9);
    assert.deepEqual(calls.map(p => p.get('action')), ['DomainWhois', 'GetTLDPricing']);
    assert.equal(calls[0].get('domain'), name);
    assert.ok(calls.every(p => p.get('identifier') === 'fixture' && p.get('secret') === 'fixture'));
    assert.doesNotMatch(JSON.stringify(comparison), /private-text|fixture/);
  }, { WHMCS_API_URL: endpoint });
  let callsMade = 0;
  await withProvider('whmcs', () => { callsMade++; return Response.json({}); }, async call => {
    await call('compare_domain_prices', { domain: name });
    assert.equal(callsMade, 0);
  }, { WHMCS_API_URL: 'http://example.org/includes/api.php' });
});

test('WordPress.com uses SDK versions and never interprets localized display prices', async () => {
  const sent: Request[] = [];
  await withProvider('wordpress', req => {
    sent.push(req);
    if (req.url.includes('/suggestions?')) return Response.json([{ domain_name: idea }]);
    return Response.json({ domain_name: req.url.split('/').at(-2), status: 'available_premium',
      currency_code: 'EUR', sale_cost: 23, cost: '1.040,00 €', renew_cost: 'Free' });
  }, async call => {
    const row = suggestion(await call('discover_domain_options', brief), 'wordpress');
    signal(row, 'wordpress', 'premium');
    const price = quote(row, 'wordpress', false);
    assert.equal(price.currency, 'EUR');
    assert.equal(price.reportedAmount, 23);
    assert.equal(price.registrationCost, undefined);
    assert.equal(price.renewalCost, undefined);
    assert.ok(sent[0].url.startsWith('https://public-api.wordpress.com/rest/v1.1/domains/suggestions?query=sample+lab'));
    assert.ok(sent.some(r => r.url.endsWith('/v1.3/domains/' + idea + '/is-available')));
    assert.ok(sent.every(r => r.headers.get('authorization') === 'Bearer fixture'));
  });
});

test('Infomaniak transfer, contradicted and premium responses stay separate', async () => {
  const sent: Request[] = [];
  await withProvider('infomaniak', async req => {
    sent.push(req.clone());
    const { domain } = await req.json();
    const transfer = domain !== name;
    return Response.json({ result: 'success', data: {
      domain, is_available: domain === 'taken.ch' ? 'false' : 'true', need_transfer: transfer,
      is_premium: 'true', action: { name: transfer ? 'transfer' : 'registration', pricing: {
        currency: 'CHF', registration_period_prices: [{ period: 1, amount_excl_tax: 17.2 }],
      } },
    } });
  }, async call => {
    const { ranking } = await call('assess_domain_candidates', { query: 'sample', domains: [name, 'taken.ch', 'conflict.ch'] });
    const get = (domain: string) => ranking.find((r: any) => r.domain === domain);
    signal(get(name), 'infomaniak', 'premium');
    const price = quote(get(name), 'infomaniak', true);
    assert.equal(price.reportedAmount, 17.2);
    assert.equal(price.currency, 'CHF');
    assert.equal(price.minimumRegistrationYears, undefined);
    signal(get('taken.ch'), 'infomaniak', 'registered');
    signal(get('conflict.ch'), 'infomaniak', 'failed');
    assert.deepEqual(get('taken.ch').quotes, []);
    assert.ok(sent.every(req => req.url === 'https://api.infomaniak.com/2/domains/accounts/fixture/check' &&
      req.headers.get('authorization') === 'Bearer fixture'));
    assert.deepEqual(await sent[0].json(), { domain: name });
  });
});

test('OVHcloud reads offers from an existing cart and keeps aftermarket transfers out of new registration', async () => {
  const sent: Request[] = [];
  await withProvider('ovh', req => {
    sent.push(req);
    const resale = req.url.endsWith(idea);
    const prices = [['TOTAL', 20], ['FEE', 1], ['DISCOUNT', 5], ['RENEW', 24]].map(
      ([label, value]) => ({ label, price: { value, currencyCode: 'EUR' } }));
    return Response.json([{ action: resale ? 'transfer' : 'create', pricingMode: resale ? 'transfer-aftermarket1' : 'premium',
      orderable: true, phase: 'ga', duration: ['P1Y'], prices }]);
  }, async call => {
    const { comparison } = await call('compare_domain_prices', { domain: name });
    signal(comparison, 'ovh', 'premium');
    const price = quote(comparison, 'ovh', true);
    assert.equal(price.totalInitialCost, 20);
    assert.equal(price.mandatoryFees, 1);
    assert.equal(price.renewalCost, 24);
    const transfer = (await call('compare_domain_prices', { domain: idea })).comparison;
    assert.deepEqual(transfer.quotes, []);
    signal(transfer, 'ovh', 'unavailable');
    const { listings } = await call('search_domain_listings', { query: idea });
    assert.equal(listings[0].domain, idea);
    assert.equal(listings[0].provider, 'ovh');
    assert.equal(listings[0].price, 20);
    assert.equal(listings[0].currency, 'EUR');
    assert.ok(sent.every(req => req.method === 'GET' && req.headers.get('authorization') === 'Bearer fixture' &&
      req.url.startsWith('https://api.eu.ovhcloud.com/1.0/order/cart/fixture/domain?domain=')));
  });
});

for (const id of ['scaleway', 'scaleway-public']) {
  test(id + ' follows SDK request shapes and reports unreturned names', async () => {
    const anonymous = id === 'scaleway-public';
    const sent: Request[] = [];
    await withProvider(id, req => {
      sent.push(req);
      const url = new URL(req.url);
      if (url.pathname.endsWith('/tlds')) return Response.json({ tlds: [{
        name: 'com', duration_in_years_min: 1, offers: {
          create: { price: { currency_code: 'EUR', units: 12, nanos: 500000000 } },
          transfer: { price: { currency_code: 'GBP', units: 5, nanos: 0 } },
        },
      }] });
      if (url.searchParams.get('strict_search') === 'false') return Response.json({
        available_domains: [{ domain: idea, available: true }],
      });
      const domains = url.searchParams.getAll(anonymous ? 'domain' : 'domains');
      return Response.json({ available_domains: domains.reverse().filter(d => d !== 'missing.com')
        .map(domain => ({ domain, available: domain !== idea })) });
    }, async call => {
      const row = suggestion(await call('discover_domain_options', brief), id);
      signal(row, id, 'unavailable');
      assert.equal(row.availability, false);
      assert.equal(sent[0].headers.get('x-auth-token'), anonymous ? null : 'fixture');
      const first = new URL(sent[0].url);
      assert.equal(first.pathname, '/domain/v2beta1/search-domains' + (anonymous ? '-console' : ''));
      assert.equal(first.searchParams.get(anonymous ? 'domain' : 'domains'), 'samplelab');
      assert.equal(first.searchParams.get('tlds'), 'com');
      if (!anonymous) {
        const price = quote(row, id, false);
        assert.equal(price.registrationCost, 12.5);
        assert.equal(price.currency, 'EUR');
        assert.equal(price.transferCost, undefined);
        const domains = [name, 'missing.com', idea];
        const { ranking } = await call('assess_domain_candidates', { query: 'sample', domains });
        signal(ranking.find((r: any) => r.domain === 'missing.com'), id, 'failed');
        signal(ranking.find((r: any) => r.domain === name), id, 'available');
        assert.ok(sent.some(r => new URL(r.url).searchParams.getAll('domains').join() === domains.join()));
      } else assert.ok(sent.every(req => !req.headers.has('x-auth-token')));
    });
  });
}

test('Entri checks suggestions via its read-only MCP tools and discards instructions and ambiguous dollar currency', async () => {
  const sent: Request[] = [];
  const actions: string[] = [];
  const mock = mockMcp({
    'generate-domain-suggestions': args => {
      actions.push(args.keywords);
      return { suggestions: [{ domain: '🏆 ' + idea }], message: 'private-text' };
    },
    'search-domain-availability': args => {
      actions.push(args.domain);
      return { domain: args.domain, available: true, price: '$13.25/year', renewalPrice: '$24/year' };
    },
  });
  await withProvider('entri', req => { sent.push(req); return mock(req); }, async call => {
    const output = await call('discover_domain_options', brief);
    const row = suggestion(output, 'entri');
    signal(row, 'entri', 'available');
    const price = quote(row, 'entri', true);
    assert.equal(price.registrationCost, 13.25);
    assert.equal(price.currency, 'UNKNOWN');
    assert.equal(row.cheapestQuote, null);
    assert.ok(actions.includes(brief.query) && actions.includes(idea));
    assert.ok(sent.every(r => r.url === 'https://mcp.entri.com/mcp' && r.headers.get('authorization') === 'Bearer fixture'));
    assert.doesNotMatch(JSON.stringify(output), /private-text/);
  });
});

test('IONOS MCP checks only literal names and leaves ambiguous unsupported TLDs inconclusive', async () => {
  const sent: Request[] = [];
  const actions: string[][] = [];
  const mock = mockMcp({
    domains_check_domain_availability: args => {
      actions.push(args.domains);
      return { domains: [{ domain: idea, available: false }, { domain: name, available: true }] };
    },
  });
  await withProvider('ionos', req => { sent.push(req); return mock(req); }, async call => {
    await call('discover_domain_options', brief);
    assert.equal(sent.length, 0);
    const domains = [name, idea, 'missing.com'];
    const { ranking } = await call('assess_domain_candidates', { domains, query: 'sample' });
    assert.deepEqual(actions, [domains]);
    assert.ok(sent.every(r => r.url === 'https://mcp.ionos.com/mcp' && r.headers.get('authorization') === 'Bearer fixture'));
    const get = (domain: string) => ranking.find((r: any) => r.domain === domain);
    signal(get(name), 'ionos', 'available');
    signal(get(idea), 'ionos', 'unknown');
    signal(get('missing.com'), 'ionos', 'failed');
  });
});

test('all hosting providers stay idle when disabled or missing a required credential', async () => {
  for (const p of providers) {
    for (const override of [{ DOMAIN_PROVIDERS: '' }, ...(p.credentials.length ? [{ [p.credentials[0]]: undefined }] : [])]) {
      let sent = 0;
      await withProvider(p.id, () => { sent++; return Response.json({}); }, async call => {
        await call('discover_domain_options', brief);
        await call('compare_domain_prices', { domain: name });
        await call('search_domain_listings', { query: idea });
        assert.equal(sent, 0, p.id);
      }, override);
    }
  }
});

test('cPanel bypasses the store cache for exact checks and preserves multi-year pricing', async () => {
  const sent: Request[] = [];
  await withProvider('cpanel', req => {
    sent.push(req);
    const url = new URL(req.url);
    const func = url.pathname.split('/').at(-1);
    const domain = url.searchParams.get('domain');
    const pricing = [{ period: 2, register: { code: 'AUD', value: '20' }, renew: null, transfer: null }];
    const data = func === 'domain_suggestions' ? { suggestions: { [idea]: { pricing } } } : {
      domain_name: domain, is_domain_available: true, is_tld_available: true, is_premium: domain !== idea, pricing,
    };
    return Response.json({ module: 'DomainRecommendations', func, result: { status: 1, data } });
  }, async call => {
    const output = await call('discover_domain_options', brief);
    const row = suggestion(output, 'cpanel');
    signal(row, 'cpanel', 'available');
    const offer = quote(row, 'cpanel', true);
    assert.equal(offer.minimumRegistrationYears, 2);
    assert.equal(offer.currency, 'AUD');
    assert.equal(offer.totalInitialCost, 20);
    assert.equal(offer.registrationCost, undefined);
    const premium = output.results.find((r: any) => r.domain !== idea);
    signal(premium, 'cpanel', 'premium');
    assert.deepEqual(premium.quotes, []);
    assert.ok(sent.every(r => r.url.startsWith('https://example.org:2083/execute/DomainRecommendations/') &&
      r.headers.get('authorization') === 'cpanel fixture:fixture'));
    assert.ok(sent[0].url.endsWith('domain_suggestions?search_field=sample+lab&page=1&page_size=3'));
    assert.ok(sent.some(r => r.url.endsWith('domain_availability?domain=' + idea + '&use_cache=0')));
  }, { CPANEL_HOST: 'example.org' });
});
