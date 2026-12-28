import test from 'node:test';
import assert from 'node:assert/strict';
import { withProvider } from './helpers.js';
import { providers } from '../src/providers/registrars.js';

// Synthetic examples using the operation/field definitions indexed by provider
// in docs/providers/registrars.json. No captured customer responses or tokens.
const domain = 'sample.com';
const other = 'sample.net';
const query = 'sample';
const tlds = ['com'];
const discovery = { query, tlds, includeUnavailable: true, maxBaseNames: 1, maxResults: 4 };
function find(rows: any[], name = domain) {
  const row = rows.find(item => item.domain === name);
  assert.ok(row, 'Expected normalized domain ' + name);
  return row;
}
function signal(row: any, id: string, status: string) {
  const evidence = row.availabilitySignals.find((s: any) => s.source === id);
  assert.ok(evidence);
  assert.equal(evidence.status, status);
  assert.ok(evidence.upstream);
}
function quote(row: any, id: string, exact = true) {
  const item = row.quotes.find((q: any) => q.registrar === id && q.exact === exact);
  assert.ok(item, 'Expected price from ' + id);
  return item;
}

test('GoDaddy v3 asks for registry accuracy, rejects cached positives and never emits quote tokens', async () => {
  const seen: { url: URL; auth: string | null; body: any }[] = [];
  const price = { currencyCode: 'USD', value: 1899 };
  const item = { domain, available: true, definitive: true, inventory: 'REGISTRY',
    prices: [{ term: 'YEAR', period: 1, price }] };
  await withProvider('godaddy', async req => {
    const url = new URL(req.url);
    const body = req.method === 'POST' ? await req.json() : undefined;
    seen.push({ url, auth: req.headers.get('authorization'), body });
    if (url.pathname.endsWith('/registration-quotes')) {
      return Response.json({ ...item, price: { ...price, value: 1750 }, period: 1, quoteToken: 'discard-me',
        resolved: { registrantSummary: 'discard-me' }, expiresAt: new Date(Date.now() + 60_000).toISOString() });
    }
    if (url.pathname.endsWith('/suggestions')) {
      const sale = { domain: 'samplesale.com', inventory: 'PREMIUM',
        prices: [{ term: 'YEAR', period: 1, price, fees: [{ type: 'ONE_TIME_PREMIUM_DOMAIN_PURCHASE', fee: price }] }] };
      return Response.json({ items: [sale, { ...item, domain: 'samplehub.com' }] });
    }
    return Response.json({ items: body.domains.map((name: string) =>
      ({ ...item, domain: name, definitive: name !== other })).reverse() });
  }, async call => {
    const first = (await call('assess_domain_candidates', { query, domains: [domain, other] })).ranking;
    signal(find(first), 'godaddy', 'available');
    assert.equal(find(first).availability, true);
    assert.equal(find(first, other).availability, null);
    assert.equal(quote(find(first), 'godaddy', false).registrationCost, 18.99);
    const { comparison } = await call('compare_domain_prices', { domain });
    assert.equal(quote(comparison, 'godaddy').totalInitialCost, 17.5);
    assert.equal(JSON.stringify(comparison).includes('discard-me'), false);
    const { results } = await call('discover_domain_options', discovery);
    assert.deepEqual(find(results, 'samplehub.com').suggestedBy, ['godaddy']);
    assert.equal(results.some((r: any) => r.domain === 'samplesale.com'), false);
    const { listings } = await call('search_domain_listings', { query, tlds });
    assert.equal(listings.length, 1);
    assert.equal(listings[0].provider, 'godaddy');
    assert.equal(listings[0].price, 18.99);
  });
  assert.deepEqual(seen[0].body, { domains: [domain, other], optimizeFor: 'ACCURACY' });
  assert.deepEqual(seen.filter(r => r.url.pathname.endsWith('/registration-quotes')).map(r => r.body),
    [{ domain, period: 1 }]);
  assert.ok(seen.every(r => r.url.origin === 'https://api.godaddy.com' && r.auth === 'Bearer fixture' &&
    /^\/v3\/domains\/(check-availability|suggestions|registration-quotes)$/.test(r.url.pathname)));
  assert.equal(seen.at(-1)?.url.searchParams.get('sources'), 'PREMIUM');
});

test('GoDaddy Simple Money uses currency minor units and rejects unknown currency codes', async () => {
  const domains = [domain, other, 'missing.org'];
  await withProvider('godaddy', () => Response.json({
    items: ['JPY', 'TND', 'ZZZ'].map((currencyCode, i) => ({
      domain: domains[i], available: true, definitive: true, inventory: 'REGISTRY',
      prices: [{ period: 1, term: 'YEAR', price: { value: 1234, currencyCode } }],
    })),
  }), async call => {
    const { ranking } = await call('assess_domain_candidates', { query, domains });
    assert.equal(quote(find(ranking), 'godaddy', false).registrationCost, 1234);
    assert.equal(quote(find(ranking, other), 'godaddy', false).registrationCost, 1.234);
    assert.equal(find(ranking, domains[2]).quotes.length, 0);
  });
});

test('Name.com Core separates registration, discovery, TLD and third-party pricing', async () => {
  const seen: { url: URL; auth: string | null; body: any }[] = [];
  await withProvider('namecom', async req => {
    const url = new URL(req.url);
    const body = req.method === 'POST' ? await req.json() : undefined;
    seen.push({ url, auth: req.headers.get('authorization'), body });
    if (url.pathname.endsWith(':checkAvailability')) {
      return Response.json({ results: body.domainNames.map((domainName: string) =>
        domainName === other ? { domainName, purchaseType: 'registration', purchasable: true, premium: false } :
          { domainName, purchaseType: 'registration', purchasable: true, premium: true, purchasePrice: 12 }).reverse() });
    }
    if (url.pathname.endsWith(':getPricing')) {
      return Response.json({ purchasePrice: 19, renewalPrice: 22, transferPrice: 17, premium: true });
    }
    if (url.pathname.endsWith('tldpricing')) {
      return Response.json({ pricing: [{ tld: url.searchParams.get('tlds'), registrationPrice: 11.6, duration: 1 }] });
    }
    return Response.json({ results: [
      { domainName: 'newidea.com', purchaseType: 'registration', purchasable: true },
      { domainName: 'second.com', purchaseType: 'aftermarket_s', purchasable: true, purchasePrice: 550 },
    ] });
  }, async call => {
    const { comparison } = await call('compare_domain_prices', { domain });
    signal(comparison, 'namecom', 'premium');
    assert.equal(quote(comparison, 'namecom').registrationCost, 19);
    const { ranking } = await call('assess_domain_candidates', { query, domains: [domain, other] });
    assert.equal(quote(find(ranking), 'namecom', false).totalInitialCost, 12);
    assert.equal(find(ranking).quotes.length, 1);
    assert.equal(quote(find(ranking, other), 'namecom', false).registrationCost, 11.6);
    const { results } = await call('discover_domain_options', discovery);
    assert.deepEqual(find(results, 'newidea.com').suggestedBy, ['namecom']);
    const { listings } = await call('search_domain_listings', { query, tlds });
    assert.equal(listings.length, 1);
    assert.equal(listings[0].provider, 'namecom');
    assert.equal(listings[0].price, 550);
  });
  assert.deepEqual(seen[0].body, { domainNames: [domain], purchaseType: 'registration' });
  assert.equal(seen[1].url.pathname, '/core/v1/domains/sample.com:getPricing');
  assert.equal(seen[1].url.searchParams.get('years'), '1');
  assert.ok(seen.every(r => r.url.origin === 'https://api.name.com' &&
    r.auth === 'Basic ' + Buffer.from('fixture:fixture').toString('base64')));
});

test('Dynadot distinguishes registry results, cached rows and missing rows', async () => {
  const seen: Request[] = [];
  await withProvider('dynadot', req => {
    seen.push(req);
    const url = new URL(req.url);
    if (url.pathname.endsWith('/suggestion_search')) {
      return Response.json({ data: { domain_list: [{ domain_name: 'native.com' }] } });
    }
    return Response.json({ data: { domain_result_list: [
      { domain_name: other, available: true, source: 'cache' },
      { domain_name: 'SAMPLE.COM.', available: true, source: 'registry', confidence: 'high', premium: 'yes',
        price_list: [{ currency: 'USD', registration_price: '32.95' }] },
    ] } });
  }, async call => {
    const { ranking } = await call('assess_domain_candidates', { query, domains: [domain, other, 'missing.com'] });
    signal(find(ranking), 'dynadot', 'premium');
    assert.equal(quote(find(ranking), 'dynadot').reportedAmount, 32.95);
    signal(find(ranking, other), 'dynadot', 'unknown');
    signal(find(ranking, 'missing.com'), 'dynadot', 'failed');
    const { results } = await call('discover_domain_options', discovery);
    assert.deepEqual(find(results, 'native.com').suggestedBy, ['dynadot']);
  });
  assert.equal(new URL(seen[0].url).searchParams.get('domain_name_list'), 'sample.com,sample.net,missing.com');
  assert.equal(new URL(seen[1].url).pathname, '/restful/v2/domains/sample.com/suggestion_search');
  assert.ok(seen.every(req => req.headers.get('authorization') === 'Bearer fixture'));
});

test('Spaceship bulk price query uses name matching, major units and operation-specific terms', async () => {
  const requests: Request[] = [];
  const rate = (amount: string, value = 1) => ({ period: { unit: 'y', value },
    priceInDefaultCurrency: { finalPrice: { amount, currency: 'USD' }, regularPrice: { amount: '99', currency: 'USD' } } });
  await withProvider('spaceship', req => {
    requests.push(req);
    if (req.url.endsWith('/available')) return Response.json({ domains: [
      { domain: other, result: 'taken' }, { domain, result: 'available' },
    ] });
    if (req.url.endsWith('/pricing/query')) return Response.json({ domains: [
      { domain, priceClass: 'premium', prices: { register: [rate('80', 2), rate('25')], renew: [rate('45')] } },
    ] });
    return Response.json({ tld: 'net', prices: { register: [rate('14')] } });
  }, async call => {
    const { ranking } = await call('assess_domain_candidates', { query, domains: [domain, other] });
    signal(find(ranking), 'spaceship', 'premium');
    const price = quote(find(ranking), 'spaceship');
    assert.equal(price.registrationCost, 25);
    assert.equal(price.renewalCost, 45);
    assert.ok(price.promotion);
    signal(find(ranking, other), 'spaceship', 'registered');
    assert.equal(quote(find(ranking, other), 'spaceship', false).registrationCost, 14);
  });
  assert.deepEqual(await requests[0].json(), { domains: [domain, other] });
  assert.deepEqual(await requests[1].json(), { domains: [domain] });
  assert.ok(requests.every(req => req.headers.get('x-api-key') === 'fixture' && req.headers.get('x-api-secret') === 'fixture'));
});

test('NameSilo uses only the automated endpoint, preserving unknown currency and typed results', async () => {
  const urls: URL[] = [];
  await withProvider('namesilo', req => {
    const url = new URL(req.url);
    urls.push(url);
    const operation = url.pathname.split('/').at(-1);
    const data = operation === 'getPrices' ? { net: { registration: 15, transfer: 12 } } : {
      unavailable: { domain: other }, available: [{ domain, duration: 1, premium: 1, price: 42 }],
    };
    return Response.json({ request: { operation }, reply: { code: 300, ...data } });
  }, async call => {
    const { ranking } = await call('assess_domain_candidates', { query, domains: [domain, other] });
    signal(find(ranking), 'namesilo', 'premium');
    assert.equal(quote(find(ranking), 'namesilo').currency, 'UNKNOWN');
    assert.equal(quote(find(ranking), 'namesilo').registrationCost, 42);
    signal(find(ranking, other), 'namesilo', 'unavailable');
    assert.equal(quote(find(ranking, other), 'namesilo', false).transferCost, 12);
  });
  assert.deepEqual(urls.map(u => u.pathname), ['/apibatch/checkRegisterAvailability', '/apibatch/getPrices']);
  assert.ok(urls.every(u => u.searchParams.get('key') === 'fixture'));
  assert.equal(urls[0].searchParams.get('domains'), [domain, other].join(','));
});

test('NameBright registration excludes renewal-only offers and validates returned names', async () => {
  const requests: Request[] = [];
  await withProvider('namebright', req => {
    requests.push(req);
    const good = req.url.endsWith(domain);
    return Response.json({ domainName: good ? domain : other, unitPrice: 25,
      status: good ? 'AvailableForRegistration' : 'AvailableForRenewal' });
  }, async call => {
    const { ranking } = await call('assess_domain_candidates', { query, domains: [domain, other] });
    signal(find(ranking), 'namebright', 'available');
    assert.equal(quote(find(ranking), 'namebright').reportedAmount, 25);
    signal(find(ranking, other), 'namebright', 'unavailable');
  });
  assert.equal(requests[0].url, 'https://api.namebright.com/purchase/availability/sample.com');
  assert.equal(requests[0].headers.get('authorization'), 'Bearer fixture');
});

test('Epik checks repeated domain parameters and refuses malformed XML', async () => {
  const bodies: URLSearchParams[] = [];
  await withProvider('epik', async req => {
    bodies.push(new URLSearchParams(await req.text()));
    return new Response(bodies.length > 1 ? '<response>' :
      '<response><result code="1000"/><details><domain name="SAMPLE.NET" supported="false"/>' +
      '<domain name="SAMPLE.COM" available="true"/></details></response>');
  }, async call => {
    const { ranking } = await call('assess_domain_candidates', { query, domains: [domain, other] });
    signal(find(ranking), 'epik', 'available');
    assert.equal(find(ranking).availability, true);
    signal(find(ranking, other), 'epik', 'unsupported');
    const { comparison } = await call('compare_domain_prices', { domain });
    signal(comparison, 'epik', 'failed');
  });
  assert.deepEqual(bodies[0].getAll('DOMAINS[]'), [domain, other]);
  assert.equal(bodies[0].get('SIGNATURE'), 'fixture');
  assert.equal(bodies[0].get('METHOD'), 'check');
});

test('ClouDNS batches multiple extensions sharing one label', async () => {
  const bodies: URLSearchParams[] = [];
  await withProvider('cloudns', async req => {
    bodies.push(new URLSearchParams(await req.text()));
    return Response.json({ [other]: 0, [domain]: 1 });
  }, async call => {
    const { ranking } = await call('assess_domain_candidates', { query, domains: [domain, other] });
    signal(find(ranking), 'cloudns', 'available');
    signal(find(ranking, other), 'cloudns', 'unavailable');
    assert.equal(find(ranking).availability, null);
  });
  assert.equal(bodies.length, 1);
  assert.deepEqual(bodies[0].getAll('tld[]'), ['com', 'net']);
  assert.equal(bodies[0].get('name'), 'sample');
  assert.equal(bodies[0].get('auth-id'), 'fixture');
  assert.equal(bodies[0].get('auth-password'), 'fixture');
});

test('REG.RU keeps RUR premium pricing and a separate account tariff', async () => {
  const bodies: URLSearchParams[] = [];
  await withProvider('regru', async req => {
    bodies.push(new URLSearchParams(await req.text()));
    const answer = req.url.endsWith('/get_prices') ?
      { currency: 'RUR', prices: { net: { reg_price: '500', reg_min_period: '1' } } } :
      { domains: [{ dname: other, error_code: 'DOMAIN_ALREADY_EXISTS' },
        { dname: domain, result: 'Available', is_premium: '1', price: '7200', currency: 'RUR' }] };
    return Response.json({ result: 'success', answer });
  }, async call => {
    const { ranking } = await call('assess_domain_candidates', { query, domains: [domain, other] });
    signal(find(ranking), 'regru', 'premium');
    assert.equal(quote(find(ranking), 'regru').currency, 'RUR');
    signal(find(ranking, other), 'regru', 'registered');
    assert.equal(quote(find(ranking, other), 'regru', false).registrationCost, 500);
  });
  assert.deepEqual(JSON.parse(bodies[0].get('input_data')!).domains, [{ dname: domain }, { dname: other }]);
  assert.equal(bodies[0].get('username'), 'fixture');
  assert.equal(bodies[0].get('password'), 'fixture');
});

test('REG.RU keyword, recent deletion and expiring inventory remain separate from registration', async () => {
  const requests: Record<string, unknown>[] = [];
  await withProvider('regru', async req => {
    const params = new URLSearchParams(await req.text());
    const input = JSON.parse(params.get('input_data')!);
    requests.push(input);
    const operation = new URL(req.url).pathname.split('/').at(-1);
    const answers: Record<string, unknown> = {
      get_suggest: { suggestions: [{ name: 'samplekit', avail_in: ['ru', 'net'] }] },
      get_deleted: { domains: [{ domain_name: 'samplesite.ru', registered: 'NOT REGISTERED' }] },
      get_rereg_data: [{ dname: 'samplesale.ru', bid: '234', price: '99999' }],
      get_prices: { prices: {} },
      check: { domains: input.domains?.map((name: any) => ({ ...name, error_code: 'DOMAIN_ALREADY_EXISTS' })) },
    };
    return Response.json({ result: 'success', answer: answers[operation!] });
  }, async call => {
    const { results } = await call('discover_domain_options', { ...discovery, tlds: ['ru'] });
    assert.deepEqual(find(results, 'samplekit.ru').suggestedBy, ['regru']);
    assert.deepEqual(find(results, 'samplesite.ru').suggestedBy, ['regru']);
    assert.equal(find(results, 'samplesite.ru').availability, false);
    const { listings } = await call('search_domain_listings', { query, tlds: ['ru'] });
    assert.equal(listings[0].provider, 'regru');
    assert.equal(listings[0].price, 234);
  });
  assert.deepEqual(requests[0], { word: query, tlds: ['ru'] });
  assert.deepEqual(requests.at(-1), { dname_matching: query, zone: 'ru', limit_from: 0 });
});

test('UD user API separates registered offers and pending-delete inventory from new registration', async () => {
  const requests: Request[] = [];
  await withProvider('unstoppable', req => {
    requests.push(req);
    if (req.url.endsWith('ud_tld_list')) return Response.json({ tlds: ['com', 'net'] });
    if (req.url.endsWith('ud_expireds_list')) return Response.json({ domains: [{ name: 'drops.com', status: 'COMING_SOON' }] });
    return Response.json({ results: [
      { name: 'sale.com', available: true, marketplace: { source: 'sedo', status: 'registered-listed-for-sale' },
        pricing: { currency: 'USD', amount: 50000 } },
      { name: domain, available: true, marketplace: { source: 'unstoppable_domains', status: 'available' },
        pricing: { amount: 999, listAmount: 1499, currency: 'USD' } },
    ] });
  }, async call => {
    const { ranking } = await call('assess_domain_candidates', { query, domains: [domain, 'sale.com'] });
    signal(find(ranking), 'unstoppable', 'available');
    assert.equal(quote(find(ranking), 'unstoppable').totalInitialCost, 9.99);
    signal(find(ranking, 'sale.com'), 'unstoppable', 'registered');
    assert.equal(find(ranking, 'sale.com').quotes.length, 0);
    const { results } = await call('discover_domain_options', discovery);
    assert.deepEqual(find(results).suggestedBy, ['unstoppable']);
    const { listings } = await call('search_domain_listings', { query, tlds });
    assert.equal(find(listings, 'sale.com').provider, 'unstoppable');
    assert.equal(find(listings, 'sale.com').upstream, 'sedo');
    assert.equal(find(listings, 'sale.com').price, 500);
    assert.equal(find(listings, 'drops.com').kind, 'pending delete');
  });
  assert.ok(requests.every(req => req.method === 'POST' && req.headers.get('authorization') === 'Bearer fixture'));
  assert.deepEqual((await requests[1].json()).query, [domain, 'sale.com']);
});

test('UD reseller uses partner queries and USD cents, excluding private owner details', async () => {
  const requests: Request[] = [];
  const price = { type: 'STANDARD', subTotal: { usdCents: 1255 }, listPrice: { usdCents: 1255 } };
  const constraints = { registration: { period: { min: 1 } } };
  await withProvider('unstoppable-reseller', req => {
    requests.push(req);
    const path = new URL(req.url).pathname;
    if (path.endsWith('/listings')) return Response.json({ items: [
      { domain, status: 'ACTIVE', listPrice: { usdCents: 14500 }, owner: { address: 'discard-me' } },
    ] });
    if (path.includes('/suggestions')) return Response.json({ items: [{ name: domain }] });
    if (path.includes('/pricing')) return Response.json({ name: path.split('/').at(-1), registration: price, constraints });
    return Response.json({ items: [
      { name: other, availability: { status: 'RESERVED', source: 'UD' } },
      { name: domain, availability: { status: 'AVAILABLE', source: 'UD', price, constraints } },
    ] });
  }, async call => {
    const { ranking } = await call('assess_domain_candidates', { query, domains: [domain, other] });
    signal(find(ranking), 'unstoppable-reseller', 'available');
    assert.equal(quote(find(ranking), 'unstoppable-reseller').registrationCost, 12.55);
    signal(find(ranking, other), 'unstoppable-reseller', 'reserved');
    assert.equal(quote(find(ranking, other), 'unstoppable-reseller', false).registrationCost, 12.55);
    const { results } = await call('discover_domain_options', discovery);
    assert.deepEqual(find(results).suggestedBy, ['unstoppable-reseller']);
    const { listings } = await call('search_domain_listings', { query, tlds });
    assert.equal(listings[0].provider, 'unstoppable-reseller');
    assert.equal(listings[0].price, 145);
    assert.equal(JSON.stringify(listings).includes('discard-me'), false);
  });
  assert.ok(requests.every(req => req.method === 'GET' && req.headers.get('authorization') === 'Bearer fixture'));
  assert.deepEqual(new URL(requests[0].url).searchParams.getAll('query'), [domain, other]);
});

test('registrar adapters are inert when disabled or missing required access', async () => {
  for (const provider of providers) {
    let sent = 0;
    const reply = () => { sent++; return Response.json({}); };
    const compare = async (call: any) => { await call('compare_domain_prices', { domain }); };
    await withProvider(provider.id, reply, compare, { DOMAIN_PROVIDERS: '' });
    await withProvider(provider.id, reply, compare, { [provider.credentials[0]]: undefined });
    assert.equal(sent, 0, provider.id);
  }
});
