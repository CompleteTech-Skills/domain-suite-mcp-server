import assert from 'node:assert/strict';
import { test } from 'node:test';
import { withProvider } from './helpers.js';

// Synthetic, reduced fixtures derived from the response examples and SDK models
// linked per adapter in docs/providers/indirect.json. No live results or keys.
const domain = 'sample.com';
const other = 'different.ai';
const domains = [domain, other, 'missing.net'];
const stamp = new Date().toISOString();
const indexed = { domain, status: 'available' };
const helenis = 'domain-availability-whois-lookup-rdap.p.rapidapi.com';
const impakt = 'domain-email-toolkit-api.p.rapidapi.com';
const examples: Record<string, {
  url: string; body?: object; response: object; status: string; evidence: string; quote?: number;
}> = {
  'rapidapi-helenis': {
    url: 'https://' + helenis + '/v1/domain/availability/bulk', body: { domains }, status: 'registered', evidence: 'rdap',
    response: { results: [{ domain: other, source: 'whois', status: 'registered', available: false },
      { ...indexed, source: 'rdap', available: true }] },
  },
  'impakt-rapidapi': {
    url: 'https://' + impakt + '/domains/availability?domains=' + encodeURIComponent(domains.join(',')) + '&details=false',
    status: 'registered', evidence: 'dns', response: { results: [
      { domain: other, status: 'registered', available: false, method: 'rdap', checkedAt: stamp },
      { domain, status: 'likely_available', method: 'dns', checkedAt: stamp },
    ] },
  },
  searchwire: {
    url: 'https://searchwire.dev/v1/domains/check?fresh=1', body: { domains }, status: 'registered', evidence: 'rdap',
    response: { items: [{ domain: other, source: 'whois', registered: true, cached: false, origin: 'registry' },
      { domain, registered: false, source: 'rdap', cached: false, origin: 'registry' }] },
  },
  bulksearch: {
    url: 'https://api.bulksearch.domains/v1/check', body: { domains }, status: 'reserved', evidence: 'indexed',
    response: { results: [{ domain: other, status: 'unknown', detail: 'reserved' }, indexed] },
  },
  'lemon-domains': {
    url: 'https://lemon.domains/api/tools/availability?names=' + encodeURIComponent(domains.join(',')),
    status: 'unknown', evidence: 'indexed', response: { rows: [{ domain: other, status: 'dropping' }, indexed] },
  },
  dotsweep: {
    url: 'https://dotsweep.com/check', body: { domains }, status: 'registered', evidence: 'rdap', quote: 10.64,
    response: { results: [{ domain: other, status: 'taken', confidence: 'certain', source: 'rdap' },
      { ...indexed, source: 'rdap', confidence: 'certain', price: { currency: 'USD', registration: 10.64,
        renewal: 12, promo_first_year: true } }] },
  },
  interweb: {
    url: 'https://api.interweb.ao/v1/whois?domains=' + encodeURIComponent(domains.join(',')),
    status: 'unsupported', evidence: 'whois', quote: 2500,
    response: { data: [{ domain: other, status: 'error', error: { details: { reason: 'extension_not_supported' } } },
      { ...indexed, checked_at: stamp, available: true, price: { currency: 'AOA', register: 2500, transfer: 0 } }] },
  },
  whoisfreaks: {
    url: 'https://api.whoisfreaks.com/v3.0/domain/availability?apiKey=fixture&source=whois',
    body: { domainNames: domains }, status: 'registered', evidence: 'whois',
    response: { bulk_domain_availability_response: [
      { domain: other.toUpperCase(), status: true, availability: 'UNAVAILABLE', lifecycle_stage: 'registered' },
      { domain, status: true, availability: 'AVAILABLE' }, { status: true, domain: null }] },
  },
};

for (const [id, fixture] of Object.entries(examples)) {
  test(id + ' uses a native batch, canonicalizes names and reports omissions', async () => {
    const requests: object[] = [];
    const headers: unknown[] = [];
    await withProvider(id, async req => {
      requests.push({ url: req.url, method: req.method, body: req.body ? await req.json() : undefined });
      headers.push([req.headers.get('X-RapidAPI-Host'), req.headers.get('X-RapidAPI-Key')]);
      return Response.json(fixture.response, { status: id === 'whoisfreaks' ? 206 : 200 });
    }, async call => {
      const { ranking } = await call('assess_domain_candidates', { query: 'sample', domains });
      const byName = (name: string) => ranking.find((row: { domain: string }) => row.domain === name);
      const first = byName(domain);
      assert.equal(first.availability, null);
      assert.equal(first.availabilitySignals[0].source, id);
      assert.equal(first.availabilitySignals[0].status, 'unknown');
      assert.equal(first.availabilitySignals[0].evidence, fixture.evidence);
      assert.equal(byName(other).availabilitySignals[0].status, fixture.status);
      assert.equal(byName('missing.net').availabilitySignals[0].status, 'failed');
      if (fixture.quote) {
        const quote = first.quotes[0];
        assert.equal(quote.registrationCost, fixture.quote);
        assert.equal(quote.registrar, id);
        assert.equal(quote.exact, false);
        assert.equal(first.cheapestQuote, null);
      }
    });
    assert.deepEqual(requests, [{ url: fixture.url, method: fixture.body ? 'POST' : 'GET', body: fixture.body }]);
    if (id.includes('rapidapi')) assert.deepEqual(headers, [[new URL(fixture.url).host, 'fixture']]);
    else assert.deepEqual(headers, [[null, null]]);
  });
}

const singles: Record<string, {
  url: string; response: object; status: string; auth?: string[]; body?: object;
}> = {
  impakt: {
    url: 'https://api.impakt.dev/domains/availability?domains=sample.com',
    response: { results: [{ domain, method: 'rdap', available: false, status: 'registered', checkedAt: stamp }] },
    status: 'registered',
  },
  whoisxml: {
    url: 'https://domain-availability.whoisxmlapi.com/api/v1?apiKey=fixture&domainName=sample.com&credits=DA&mode=DNS_AND_WHOIS&rdap=0&outputFormat=JSON',
    response: { DomainInfo: { domainName: 'Sample.com.', domainAvailability: 'AVAILABLE' } }, status: 'unknown',
  },
  fastly: {
    url: 'https://api.fastly.com/domain-management/v1/tools/status?domain=sample.com',
    response: { domain, scope: 'precise', status: 'inactive' }, status: 'available', auth: ['Fastly-Key', 'fixture'],
  },
  whoxy: {
    url: 'https://api.whoxy.com/?key=fixture&whois=sample.com',
    response: { status: 1, domain_name: domain, domain_registered: 'yes' }, status: 'registered',
  },
  'api-ninjas': {
    url: 'https://api.api-ninjas.com/v1/domain?domain=sample.com', auth: ['X-Api-Key', 'fixture'],
    response: { domain, available: false, creation_date: 100, registrar: 'Registrar' }, status: 'registered',
  },
  ip2whois: {
    url: 'https://api.ip2whois.com/v2?key=fixture&domain=sample.com',
    response: { domain, create_date: '2026-01-01T00:00:00Z', registrant: 'discard-this' }, status: 'registered',
  },
  whoisjson: {
    url: 'https://whoisjson.com/api/v1/domain-availability?domain=sample.com', auth: ['Authorization', 'TOKEN=fixture'],
    response: { domain, available: true }, status: 'unknown',
  },
  scrappa: {
    url: 'https://scrappa.co/api/domains/availability?domain=sample.com', auth: ['X-API-KEY', 'fixture'],
    response: { domain, status: 'registered', available: false, registered: true, source: 'rdap', rdap_status_code: 200 },
    status: 'registered',
  },
  domaintools: {
    url: 'https://api.domaintools.com/v1/sample.com/rdap/parsed/', auth: ['X-Api-Key', 'fixture'],
    response: { response: { domain_rdap: [{ source: 'registry', timestamp: stamp,
      record: JSON.stringify({ objectClassName: 'domain', ldhName: domain }) }] } }, status: 'registered',
  },
  enczone: {
    url: 'https://www.enczone.com/api_whois.php?domain=sample.com',
    response: { domain, ok: true, available: true, register_price: '12.99', renew_price: '14.99' }, status: 'unknown',
  },
  botoi: {
    url: 'https://api.botoi.com/v1/domain/availability', body: { domain },
    response: { success: true, data: { domain, registered: false, available: true } }, status: 'unknown',
  },
  monwhois: {
    url: 'https://monwhois.fr/api/v1/domaine/sample.com?actualiser=1', auth: ['Authorization', 'Bearer fixture'],
    response: { cible: domain, collecte_le: stamp, depuis_le_cache: false, perime: false,
      type: 'domain', donnees: { status: 'registered' } }, status: 'registered',
  },
};

for (const [id, fixture] of Object.entries(singles)) {
  test(id + ' constructs the check and retains the evidence source', async () => {
    const seen: unknown[] = [];
    await withProvider(id, async req => {
      seen.push([req.url, req.method, fixture.auth && req.headers.get(fixture.auth[0]), req.body ? await req.json() : undefined]);
      return Response.json(fixture.response);
    }, async call => {
      const { comparison } = await call('compare_domain_prices', { domain });
      const signal = comparison.availabilitySignals[0];
      assert.equal(signal.source, id);
      assert.equal(signal.status, fixture.status);
      assert.equal(comparison.consensusAvailable, fixture.status === 'registered' ? false : id === 'fastly' ? true : null);
      assert.doesNotMatch(JSON.stringify(comparison), /discard-this|fixture/);
      if (id === 'enczone') {
        const quote = comparison.quotes[0];
        assert.deepEqual([quote.registrar, quote.registrationCost, quote.renewalCost, quote.exact], [id, 12.99, 14.99, false]);
      }
    });
    assert.deepEqual(seen, [[fixture.url, fixture.body ? 'POST' : 'GET', fixture.auth?.[1], fixture.body]]);
  });
}

test('Interweb separates the account quote from a catalog estimate and preserves AOA', async () => {
  const seen: unknown[] = [];
  await withProvider('interweb', async req => {
    const url = new URL(req.url);
    seen.push([url.pathname + url.search, req.headers.get('Authorization'), req.headers.get('X-API-Mode')]);
    if (url.pathname.endsWith('/tlds')) return Response.json({
      data: [{ extension: '.ao', currency: 'AOA', register: { '2': 3800 }, renew: { '1': 2000 }, transfer: { '1': 0 } }],
    });
    const name = url.searchParams.get('domain');
    return Response.json({ data: name === 'sample.ao' ? {
      domain: name, status: 'available', available: true, currency: 'AOA', portal_only: false,
      one_year_price: { register: 1900, transfer: 0 }, prices: [{ years: 1, register: 1900 }],
    } : { domain: name, status: 'unknown', available: null } });
  }, async call => {
    const { comparison } = await call('compare_domain_prices', { domain: 'sample.ao' });
    const quote = comparison.quotes[0];
    assert.deepEqual([quote.registrar, quote.exact, quote.currency, quote.totalInitialCost, quote.transferCost],
      ['interweb', true, 'AOA', 1900, 0]);
    assert.equal(comparison.consensusAvailable, null);
    const { comparison: fallback } = await call('compare_domain_prices', { domain: 'another.ao' });
    const estimate = fallback.quotes[0];
    assert.deepEqual([estimate.registrar, estimate.exact, estimate.currency, estimate.totalInitialCost,
      estimate.minimumRegistrationYears], ['interweb', false, 'AOA', 3800, 2]);
  }, { INTERWEB_API_KEY: 'fixture' });
  assert.deepEqual(seen, ['/v1/domains/availability?domain=sample.ao', '/v1/domains/availability?domain=another.ao',
    '/v1/catalog/tlds?extension=ao'].map(url => [url, 'Bearer fixture', 'production']));
});

const suggestions: Record<string, [string, object]> = {
  'rapidapi-helenis': ['/check?name=sample&tlds=com', { name: 'sample', results: [{ ...indexed, available: true }] }],
  'impakt-rapidapi': ['?names=sample&tlds=com&details=false', { results: [{ ...indexed, available: true }] }],
  bulksearch: ['/v1/names', { results: [{ name: 'sample', available: ['com'] }] }],
  'lemon-domains': ['?names=sample&tlds=com', { rows: [indexed] }],
  whoisxml: ['domains-subdomains-discovery.whoisxmlapi.com/api/v2', { domainsList: [domain] }],
  whoisfreaks: ['sug=true', { domain_available_response: [{ domain, availability: 'AVAILABLE' }] }],
  whoxy: ['reverse=whois&keyword=sample', { status: 1, search_result: [{ domain_name: domain }] }],
  fastly: ['/suggest?query=sample&defaults=com', { results: [{ domain }, { domain: 'invalid.net', path: '/extra' }] }],
  interweb: ['/v1/whois/sample.com', { data: { domain, alternatives: [{ domain }] } }],
};

for (const [id, [marker, payload]] of Object.entries(suggestions)) {
  test(id + ' attributes native suggestions and checks names separately', async () => {
    const requests: Request[] = [];
    await withProvider(id, async req => {
      requests.push(req);
      if (req.url.includes(marker)) return Response.json(payload);
      return Response.json((examples[id] ?? singles[id]).response);
    }, async call => {
      const { results } = await call('discover_domain_options', {
        query: 'sample', tlds: ['com'], maxResults: 1, maxBaseNames: 1, includeUnavailable: true,
      });
      assert.equal(results[0].domain, domain);
      assert.deepEqual(results[0].suggestedBy, [id]);
      assert.equal(results[0].availabilitySignals[0].source, id);
      assert.notEqual(results[0].availabilitySignals[0].status, 'failed');
    });
    assert.equal(requests.length, 2);
    if (id === 'whoisxml') assert.deepEqual(await requests[0].json(),
      { apiKey: 'fixture', domains: { include: ['sample.*'] } });
    if (id === 'bulksearch') assert.deepEqual(await requests[0].json(), { names: ['sample'], tlds: ['com'] });
  });
}

for (const [id, path, payload] of [
  ['fastly', '/domain-management/v1/tools/status?domain=sample.com&scope=estimate',
    { domain, offers: [{ price: '345', currency: 'EUR', vendor: 'example' }] }],
  ['dotsweep', '/whois/sample.com', { domain, offer: { kind: 'listed', url: 'ignore-this' } }],
  ['bulksearch-dropping', '/v1/data/dropping?tlds=com&limit=1000',
    { feed: 'dropping', date: '2026-12-01', rows: [{ domain, state: 'pending_delete' }] }],
] as const) {
  test(id + ' exposes separate aftermarket inventory', async () => {
    const seen: string[] = [];
    await withProvider(id, async req => {
      const url = new URL(req.url);
      seen.push(url.pathname + url.search);
      return Response.json(payload);
    }, async call => {
      const { listings } = await call('search_domain_listings', { query: domain, tlds: ['com'] });
      assert.deepEqual([listings[0].provider, listings[0].domain], [id, domain]);
      assert.doesNotMatch(JSON.stringify(listings), /ignore-this/);
      if (id === 'fastly') assert.deepEqual([listings[0].price, listings[0].currency], [345, 'EUR']);
    });
    assert.deepEqual(seen, [path]);
  });
}

test('A malformed, wrong-name, estimated or compound Fastly status cannot confirm availability', async () => {
  for (const payload of [{ domain, status: 'inactive reserved' }, { domain, status: 'inactive', scope: 'estimate' },
    { domain: other, status: 'inactive' }, { domain, status: true }]) {
    await withProvider('fastly', () => Response.json(payload), async call => {
      const { comparison } = await call('compare_domain_prices', { domain });
      assert.equal(comparison.consensusAvailable, null);
    });
  }
});

test('Optional credentials select the documented authenticated route without other keys', async () => {
  const seen: string[][] = [];
  const options = { LEMON_DOMAINS_TOKEN: 'one', BULKSEARCH_API_KEY: 'two', BOTOI_API_KEY: 'three' };
  for (const id of ['lemon-domains', 'bulksearch', 'botoi']) {
    await withProvider(id, async req => {
      const url = new URL(req.url);
      seen.push([url.host, url.pathname, req.headers.get('authorization')!, await req.text()]);
      return Response.json((examples[id] ?? singles[id]).response);
    }, async call => {
      const { comparison } = await call('compare_domain_prices', { domain });
      assert.equal(comparison.availabilitySignals[0].status, 'unknown');
    }, options);
  }
  assert.deepEqual(seen, [
    ['lemon.domains', '/api/v1/availability', 'Bearer one', JSON.stringify({ domains: [domain] })],
    ['api.bulksearch.domains', '/v1/check', 'Bearer two', JSON.stringify({ domains: [domain] })],
    ['api.botoi.com', '/v1/domain/availability', 'Bearer three', JSON.stringify({ domain })],
  ]);
});

test('Metered checks require both a configured key and separate opt-in', async () => {
  let calls = 0;
  for (const option of [{ WHOISXML_API_KEY: undefined }, { DOMAIN_METERED_PROVIDERS: '' }]) {
    await withProvider('whoisxml', () => { calls++; return Response.json({}); }, async call => {
      const { comparison } = await call('compare_domain_prices', { domain });
      assert.equal(comparison.consensusAvailable, null);
      assert.deepEqual(comparison.availabilitySignals, []);
    }, option);
  }
  assert.equal(calls, 0);
});

test('DomainTools absence and old records stay inconclusive', async () => {
  for (const response of [new Response(null, { status: 404 }), Response.json({ response: {
    domain_rdap: [{ source: 'registry', timestamp: '2024-01-01T00:00:00Z',
      record: JSON.stringify({ objectClassName: 'domain', ldhName: domain }) }],
  } })]) {
    await withProvider('domaintools', () => response, async call => {
      const { comparison } = await call('compare_domain_prices', { domain });
      assert.equal(comparison.availabilitySignals[0].status, 'unknown');
      assert.equal(comparison.consensusAvailable, null);
    });
  }
});
