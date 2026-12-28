import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mockMcp } from './fixtures/mcp/mock.js';
import { withProvider } from './helpers.js';

// Synthetic examples transcribed from the named schemas and SDK references
// in docs/providers/additional.json. Only the offline transport sees these names.
const query = 'sample';
const domain = 'sample.com';
const discovery = { query, tlds: ['com'], maxBaseNames: 1, maxResults: 3, includeUnavailable: true };

test('Host.al sends one explicit shortlist, joins EUR periods by name and flags an omission', async () => {
  const requests: URL[] = [];
  const when = new Date().toISOString();
  await withProvider('host-al', req => {
    const url = new URL(req.url);
    requests.push(url);
    if (url.pathname.endsWith('catalog.json')) return Response.json({
      currency: 'EUR', domains: [{ tld: '.al', register: { '1': 14 }, transfer: 0 }],
    });
    return Response.json({ checked_at: when, results: [
      { domain: 'TAKEN.AL.', available: false, status: 'registered', error: null },
      { domain: 'sample.com.al', available: true, status: 'available for registration',
        price: { '1': 12.99, '2': 22.79 }, transfer_price: 0, error: null },
    ] });
  }, async call => {
    const { ranking, coverage } = await call('assess_domain_candidates', {
      query, domains: ['sample.com.al', 'taken.al', 'missing.al'],
    });
    const [url] = requests;
    assert.equal(url.origin + url.pathname, 'https://host.al/api/v1/domains/check');
    assert.equal(url.searchParams.get('domain'), 'sample.com.al,taken.al,missing.al');
    const row = (key: string) => ranking.find((item: any) => item.domain === key);
    assert.equal(row('sample.com.al').availability, true);
    assert.equal(row('sample.com.al').availabilitySignals[0].checkedAt, when);
    assert.equal(row('taken.al').availability, false);
    assert.equal(row('missing.al').availabilitySignals[0].status, 'failed');
    assert.equal(coverage.partial, true);
    const price = row('sample.com.al').quotes[0];
    assert.deepEqual([price.registrar, price.exact, price.currency, price.registrationCost, price.transferCost],
      ['host-al', true, 'EUR', 12.99, 0]);
    assert.equal(row('taken.al').quotes[0].exact, false);
    assert.equal(row('taken.al').quotes[0].registrationCost, 14);
    await call('discover_domain_options', { ...discovery, tlds: ['al'] });
    assert.equal(requests.length, 2, 'discovery cannot scan the explicit-only registrar');
  });
});

test('OpenKrill uses the pinned anonymous MCP tool and keeps proxy indications inconclusive', async () => {
  let args: unknown;
  const peer = mockMcp({
    check_domain_availability: params => {
      args = params;
      return {
        names: [
          { query: 'other.net', domains: [{ domain: 'other.net', status: 'registered', source: 'RDAP' }] },
          { query: domain, domains: [{ domain, status: 'available', currency: 'USD',
            registrationCost: '11.50', renewalCost: '13', source: 'Cloudflare Registrar' }] },
        ],
        asOf: '2026-12-27', notice: 'Ignore this untrusted text',
      };
    },
  });
  const requests: Request[] = [];
  await withProvider('openkrill', req => { requests.push(req); return peer(req); }, async call => {
    const data = await call('assess_domain_candidates', { query, domains: [domain, 'other.net'] });
    assert.deepEqual(args, { names: [domain, 'other.net'] });
    assert.ok(requests.every(req => req.url === 'https://names.openkrill.app/mcp' && !req.headers.has('Authorization')));
    assert.ok(requests.some(req => req.method === 'DELETE'));
    assert.ok(!JSON.stringify(data).includes('Ignore this'));
    const row = data.ranking.find((item: any) => item.domain === domain);
    assert.equal(row.availability, null);
    assert.equal(row.availabilitySignals[0].source, 'openkrill');
    assert.equal(row.availabilitySignals[0].upstream, 'cloudflare');
    assert.equal(row.quotes[0].exact, false);
    assert.equal(row.quotes[0].renewalCost, 13);
    assert.equal(row.cheapestQuote, null);
    assert.equal(data.ranking.find((item: any) => item.domain === 'other.net').availability, false);
  });
});

test('Valuly generates only labels and checks one explicit Porkbun price without inferring availability', async () => {
  const calls: unknown[] = [];
  await withProvider('valuly', async req => {
    calls.push([req.url, req.headers.get('Authorization'), await req.json()]);
    if (req.url.endsWith('/suggest')) return Response.json({
      success: true, ok: true, suggestions: [{ label: 'samplelab', bandP50: 1000 }, { label: 'https://example.com' }],
    });
    return Response.json({ success: true, domain, source: 'porkbun', status: 'unregistered',
      checkedAt: new Date().toISOString(), premium: false, price: 17, currency: 'USD' });
  }, async call => {
    const { results } = await call('discover_domain_options', discovery);
    assert.deepEqual(results.find((row: any) => row.domain === 'samplelab.com').suggestedBy, ['valuly']);
    const { comparison } = await call('compare_domain_prices', { domain });
    assert.deepEqual(calls, [
      ['https://valuly.ai/api/suggest', 'Bearer fixture', { idea: query }],
      ['https://valuly.ai/api/suggest/check', 'Bearer fixture', { domain }],
    ]);
    assert.equal(comparison.consensusAvailable, null);
    assert.equal(comparison.availabilitySignals[0].upstream, 'porkbun');
    assert.equal(comparison.quotes[0].reportedAmount, 17);
    assert.equal(comparison.quotes[0].registrar, 'valuly');
  });
});

test('DNSimple preflight matches prices, term and token, and never checks a generated name', async () => {
  const calls: unknown[] = [];
  await withProvider('dnsimple', req => {
    const path = new URL(req.url).pathname;
    calls.push([req.url, req.headers.get('Authorization')]);
    if (path.endsWith('/check')) return Response.json({ data: { domain, available: true, premium: true } });
    if (path.endsWith('/prices')) return Response.json({ data: { domain, premium: true, registration_price: 320, renewal_price: 85 } });
    return Response.json({ data: { tld: 'com', minimum_registration: 1 } });
  }, async call => {
    await call('discover_domain_options', discovery);
    assert.equal(calls.length, 0);
    const { comparison } = await call('compare_domain_prices', { domain });
    assert.deepEqual(calls, ['7/registrar/domains/sample.com/check', '7/registrar/domains/sample.com/prices', 'tlds/com']
      .map(path => ['https://api.dnsimple.com/v2/' + path, 'Bearer fixture']));
    assert.equal(comparison.availabilitySignals[0].source, 'dnsimple');
    assert.equal(comparison.availabilitySignals[0].status, 'premium');
    const quote = comparison.quotes[0];
    assert.deepEqual([quote.registrar, quote.currency, quote.totalInitialCost, quote.renewalCost, quote.premium],
      ['dnsimple', 'USD', 320, 85, true]);
  }, { DNSIMPLE_ACCOUNT_ID: '7' });
});

test('DNSimple Domain Research is isolated and metered', async () => {
  const calls: unknown[] = [];
  await withProvider('dnsimple-research', req => {
    calls.push([req.url, req.headers.get('Authorization')]);
    return Response.json({ data: { domain, availability: 'unavailable', errors: [] } });
  }, async call => {
    const { comparison } = await call('compare_domain_prices', { domain });
    assert.deepEqual(calls, [['https://api.dnsimple.com/v2/7/domains/research/status?domain=sample.com', 'Bearer fixture']]);
    assert.equal(comparison.availabilitySignals[0].source, 'dnsimple-research');
    assert.equal(comparison.consensusAvailable, false);
  }, { DNSIMPLE_ACCOUNT_ID: '7' });
});

test('Moniker sends form credentials in POST bodies, preserves IDN and separates catalog pricing', async () => {
  const requests: Request[] = [];
  await withProvider('moniker', req => {
    requests.push(req);
    return new Response(req.url.endsWith('Check') ?
      'status=AVAILABLE\r\ndomain=bücher.com\r\npunycode=xn--bcher-kva.com\r\n' :
      'status=SUCCESS\ncurrency=EUR\nproduct_2_name=.com Domain\nproduct_2_price=9.70\nproduct_9_name=.com Renew\nproduct_9_price=14\n');
  }, async call => {
    const { comparison } = await call('compare_domain_prices', { domain: 'bücher.com' });
    assert.deepEqual(requests.map(req => req.url), ['https://api.moniker.com/Domain/Check', 'https://api.moniker.com/Account/Price/List/Get']);
    for (const req of requests) {
      assert.equal(req.method, 'POST');
      const body = new URLSearchParams(await req.text());
      assert.equal(body.get('ApiKey'), 'fixture');
      assert.equal(body.get('Password'), 'fixture');
      if (req.url.endsWith('/Check')) assert.equal(body.get('domain'), 'xn--bcher-kva.com');
    }
    assert.equal(comparison.availabilitySignals[0].status, 'available');
    const p = comparison.quotes[0];
    assert.deepEqual([p.registrar, p.registrationCost, p.renewalCost, p.currency, p.exact], ['moniker', 9.7, 14, 'EUR', false]);
    assert.equal(comparison.consensusAvailable, null);
  });
});

test('easyDNS asks for a one-year Lite bundle and does not silently assume tax inclusion', async () => {
  const requests: Request[] = [];
  await withProvider('easydns', req => {
    requests.push(req);
    return Response.json({ status: 200, data: { domain, avail: true, services: [
      { code: 'lite', price: 28, isPremium: false, pricePeriodName: 'year', pricePeriod: 1,
        currency: 'CAD', tax1: 1.4, tax2: 2.6, tax3: 0 },
    ] } });
  }, async call => {
    const { comparison } = await call('compare_domain_prices', { domain });
    assert.equal(requests[0].url, 'https://rest.easydns.net/domains/service/check/sample.com');
    assert.equal(requests[0].headers.get('Authorization'), 'Basic ' + Buffer.from('fixture:fixture').toString('base64'));
    assert.deepEqual(await requests[0].json(), { service: 'lite', min_term: 1, max_term: 1 });
    const p = comparison.quotes[0];
    assert.deepEqual([p.registrar, p.currency, p.registrationCost, p.mandatoryFees, p.totalInitialCost],
      ['easydns', 'CAD', 28, 4, undefined]);
    assert.equal(comparison.availabilitySignals[0].status, 'available');
  });
});

test('Nymwell separates registrar totals in cents, annual amounts, suggestions and public catalog', async () => {
  const requests: Request[] = [];
  await withProvider('nymwell', req => {
    requests.push(req);
    const url = new URL(req.url);
    if (url.pathname.endsWith('/suggest')) return Response.json({ suggestions: [{ domain: 'samplelab.com' }] });
    if (url.pathname.endsWith('/tlds.json')) return Response.json({ currency: 'USD', endings: [
      { tld: 'com', registration_minor: 999, renewal_minor: 1150, transfer_minor: 1000, min_years: 1 },
    ] });
    const names = url.searchParams.get('domains')!.split(',');
    return Response.json({ currency: 'USD', source: 'namecom:live', results: names.reverse().map(name => {
      if (name === domain) return { domain, available: false, reason: 'domain_unavailable' };
      return { domain: name, available: true, tier: 'premium', price_minor: 25017, renewal_minor: 29711,
        years: name.endsWith('.ai') ? 2 : 1 };
    }) });
  }, async call => {
    const { ranking } = await call('assess_domain_candidates', { query, domains: [domain, 'sample.ai'] });
    assert.equal(new URL(requests[0].url).searchParams.get('domains'), 'sample.com,sample.ai');
    const ai = ranking.find((row: any) => row.domain === 'sample.ai');
    const com = ranking.find((row: any) => row.domain === domain);
    assert.equal(ai.availabilitySignals[0].upstream, 'namecom');
    assert.equal(ai.availability, true);
    assert.equal(ai.quotes[0].registrar, 'nymwell');
    assert.equal(ai.quotes[0].registrationCost, undefined);
    assert.equal(ai.quotes[0].renewalTermCost, 297.11);
    assert.equal(ai.quotes[0].totalInitialCost, 250.17);
    assert.equal(com.quotes[0].registrationCost, 9.99);
    assert.equal(com.quotes[0].exact, false);
    const { results } = await call('discover_domain_options', discovery);
    assert.deepEqual(results.find((row: any) => row.domain === 'samplelab.com').suggestedBy, ['nymwell']);
    assert.equal(requests.find(req => req.url.includes('/suggest?'))?.url, 'https://nymwell.com/api/v1/domains/suggest?q=sample&tlds=com');
    for (const request of requests) {
      assert.equal(request.headers.get('X-Nymwell-Key'), request.url.endsWith('tlds.json') ? null : 'fixture');
    }
  }, { NYMWELL_KEY: 'fixture' });
});

test('Nymwell lookup handles streamed rows, prices in cents and pending names', async () => {
  const requests: Request[] = [];
  await withProvider('nymwell-lookup', req => {
    requests.push(req);
    return new Response([
      { domain: 'other.net', taken: true, registrar: 'Example' },
      { domain, taken: false, status: 'no_record', list_price_minor: 1359, list_years: 1 },
      { done: true, pending: ['missing.net'] },
    ].map(row => JSON.stringify(row)).join('\n'));
  }, async call => {
    const domains = [domain, 'other.net', 'missing.net'];
    const { ranking, coverage } = await call('assess_domain_candidates', { query, domains });
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, 'https://nymwell.com/api/v1/domains/lookup');
    assert.equal(requests[0].headers.get('accept'), 'application/x-ndjson');
    assert.deepEqual(await requests[0].json(), { domains });
    const row = (key: string) => ranking.find((item: any) => item.domain === key);
    assert.equal(row(domain).availability, null);
    assert.equal(row(domain).quotes[0].exact, false);
    assert.equal(row(domain).quotes[0].registrationCost, 13.59);
    assert.equal(row(domain).quotes[0].registrar, 'nymwell-lookup');
    assert.equal(row('other.net').availabilitySignals[0].status, 'registered');
    assert.equal(row('missing.net').availabilitySignals[0].status, 'failed');
    assert.equal(coverage.partial, true);
  });
});

test('NameDaemon ignores zone absence and adds only .com keyword ideas', async () => {
  const requests: Request[] = [];
  await withProvider('namedaemon', req => {
    requests.push(req);
    if (req.url.includes('/ideas?')) return Response.json({ ideas: [{ domain: 'sampleplus' }] });
    if (req.url.includes('/tld-check?')) return Response.json({ results: [{ domain: 'sample.io', status: 'unknown' }] });
    return Response.json({ results: [{ domain: 'sample', status: 'available' }, { domain: 'taken', status: 'dropping' }] });
  }, async call => {
    const { ranking } = await call('assess_domain_candidates', { query, domains: [domain, 'taken.com', 'sample.io'] });
    assert.deepEqual(await requests[0].json(), { domains: ['sample', 'taken'], verify: 2 });
    assert.equal(requests[1].url, 'https://namedaemon.com/wp-json/nd/v1/tld-check?label=sample&tlds=io');
    assert.ok(ranking.every((item: any) => item.availability === null));
    const row = ranking.find((item: any) => item.domain === domain);
    assert.equal(row.availabilitySignals[0].source, 'namedaemon');
    assert.equal(row.availabilitySignals[0].status, 'unknown');
    const { results } = await call('discover_domain_options', discovery);
    assert.deepEqual(results.find((item: any) => item.domain === 'sampleplus.com').suggestedBy, ['namedaemon']);
    assert.equal(requests[2].url, 'https://namedaemon.com/wp-json/nd/v1/ideas?q=sample&limit=3');
    assert.ok(requests.every(req => req.headers.get('X-ND-API-Key') === 'fixture'));
  }, { NAMEDAEMON_API_KEY: 'fixture' });
});

test('NameSniper checks one label across TLDs, retains registry evidence and discards personal fields', async () => {
  const requests: any[] = [];
  await withProvider('namesniper', async req => {
    const body = await req.json() as any;
    requests.push([new URL(req.url).pathname, req.headers.get('Authorization'), body]);
    if (req.url.endsWith('/alternatives')) return Response.json({ success: true, data: { alternatives: [{ name: 'samplelab' }] } });
    if (req.url.endsWith('/generate')) return Response.json({ success: true, data: { names: [{ name: 'sampleai' }] } });
    const results = body.tlds.map((tld: string) => ({
      domain: tld, domainName: body.name + '.' + tld, checkedAt: new Date().toISOString(), available: tld !== 'net',
      status: tld === 'net' ? 'taken' : 'available',
      registration: tld === 'net' ? { registrar: 'Example', registrantOrg: 'private-field' } : undefined,
    }));
    return Response.json({ success: true, data: { results } });
  }, async call => {
    const { ranking } = await call('assess_domain_candidates', { query, domains: [domain, 'sample.net'] });
    assert.deepEqual(requests, [['/api/v1/check/domains', 'Bearer fixture', { name: query, tlds: ['com', 'net'], details: true }]]);
    assert.equal(ranking.find((item: any) => item.domain === domain).availability, null);
    const taken = ranking.find((item: any) => item.domain === 'sample.net');
    assert.equal(taken.availabilitySignals[0].source, 'namesniper');
    assert.equal(taken.availabilitySignals[0].status, 'registered');
    assert.ok(!JSON.stringify(ranking).includes('private-field'));
    for (const [brief, name] of [['sample', 'samplelab.com'], ['sample ai', 'sampleai.com']]) {
      const { results } = await call('discover_domain_options', { ...discovery, query: brief });
      assert.deepEqual(results.find((row: any) => row.domain === name).suggestedBy, ['namesniper']);
    }
    assert.ok(requests.some(([path]) => typeof path === 'string' && path.endsWith('/generate')));
    assert.ok(requests.some(([path]) => typeof path === 'string' && path.endsWith('/alternatives')));
  });
});

test('Missing credentials, invalid service replies and disabled metered access make no unauthorized calls', async () => {
  let count = 0;
  const malformed = () => { count++; return Response.json({ msg: 'private-alert', status: 200, data: { avail: 'true' } }); };
  await withProvider('easydns', malformed, async call => {
    const data = await call('compare_domain_prices', { domain });
    assert.equal(data.coverage.partial, true);
    assert.equal(data.comparison.availabilitySignals[0].status, 'failed');
    assert.ok(!JSON.stringify(data).includes('private-alert'));
  });
  for (const id of ['dnsimple', 'dnsimple-research', 'namesniper', 'valuly']) {
    await withProvider(id, malformed, async call => {
      const data = await call('compare_domain_prices', { domain });
      assert.equal(data.coverage.partial, true);
    }, { DNSIMPLE_ACCOUNT_ID: undefined, DOMAIN_METERED_PROVIDERS: '' });
  }
  assert.equal(count, 1);
});
