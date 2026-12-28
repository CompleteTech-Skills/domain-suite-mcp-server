import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { mockMcp } from './fixtures/mcp/mock.js';
import { withProvider } from './helpers.js';

// Synthetic samples derived from each provider's OpenAPI schema, public reference
// or published MCP examples. Source URLs and versions are in docs/providers/market-more.json.
const brief = { query: 'orbit', tlds: ['com'], maxBaseNames: 1, maxResults: 8 };
const stamp = '2026-11-21T20:00:00.000Z';

test('ex2 distinguishes a cached WHOIS hint from catalogue prices, rejecting unsupported TLD responses', async () => {
  const calls: URL[] = [];
  const prices = { tld: '.com', register: 14.5, transfer: null, renew: 18 };
  const term = { currency: 'CAD', period_years: 1 };
  await withProvider('ex2', req => {
    const url = new URL(req.url);
    calls.push(url);
    if (url.pathname.endsWith('/pricing')) return Response.json({ ...term, domains: [prices] });
    if (url.searchParams.get('domain') === 'orbit.dev') return Response.json({ code: 'unsupported_tld' }, { status: 400 });
    return Response.json({ ...term, ...prices, domain: 'orbit.com', available: true });
  }, async call => {
    const { comparison } = await call('compare_domain_prices', { domain: 'orbit.com' });
    assert.equal(comparison.consensusAvailable, null);
    assert.equal(comparison.availabilitySignals[0].source, 'ex2');
    assert.equal(comparison.availabilitySignals[0].evidence, 'whois');
    const [price] = comparison.quotes;
    assert.deepEqual([price.registrar, price.exact, price.currency, price.registrationCost,
      price.renewalCost, price.transferCost], ['ex2', false, 'CAD', 14.5, 18, undefined]);
    const { results } = await call('discover_domain_options', brief);
    assert.equal(results[0].quotes[0].registrar, 'ex2');
    assert.equal(results[0].quotes[0].exact, false);
    const unsupported = await call('compare_domain_prices', { domain: 'orbit.dev' });
    assert.equal(unsupported.comparison.availabilitySignals[0].status, 'unsupported');
    assert.equal(unsupported.comparison.quotes.length, 0);
  });
  assert.equal(calls[0].href, 'https://www.ex2.com/api/v1/domains/availability?domain=orbit.com&currency=CAD');
  assert.equal(calls[1].href, 'https://www.ex2.com/api/v1/domains/pricing?tld=com&currency=CAD');
});

test('ex2-account only quotes by GET and never exposes account or address details', async () => {
  const requests: Request[] = [];
  await withProvider('ex2-account', req => {
    requests.push(req);
    return Response.json({ domain: 'orbit.com', type: 'register', years: 1, available: true,
      price: { amount: 18.25, currency: 'EUR' }, registrant: { eligible: true, country: 'private' },
      account: { name: 'private' }, fields: [], terms: {}, note: 'private' });
  }, async call => {
    const { comparison } = await call('compare_domain_prices', { domain: 'orbit.com' });
    const [price] = comparison.quotes;
    assert.deepEqual([price.registrar, price.registrationCost, price.currency, price.exact, price.upstream],
      ['ex2-account', 18.25, 'EUR', true, 'ex2']);
    assert.equal(comparison.availabilitySignals[0].source, 'ex2-account');
    assert.equal(comparison.consensusAvailable, null);
    assert.doesNotMatch(JSON.stringify(comparison), /private/);
  });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].method, 'GET');
  assert.equal(requests[0].url, 'https://api.ex2.com/api/v1/account/orders/domain?domain=orbit.com&type=register&years=1');
  assert.equal(requests[0].headers.get('authorization'), 'Bearer fixture');
});

test('onymu uses two pinned read tools, checks suggestions and ignores unrelated cross-products', async () => {
  const requests: Request[] = [];
  const calls: object[] = [];
  const peer = mockMcp({
    generate_domains(args) {
      calls.push(args);
      return { candidates: [{ domain: 'orbitlab', available: ['com', 'net'] }] };
    },
    search_domains(args) {
      calls.push(args);
      return { results: [...args.names].reverse().filter(name => name !== 'skip').map(name => ({
        name, available: ['com'], taken: ['net'], registerLinks: { 'orbit.com': 'private' },
      })) };
    },
  });
  await withProvider('onymu', req => { requests.push(req); return peer(req); }, async call => {
    const { results } = await call('discover_domain_options', brief);
    const suggested = results.find((row: any) => row.domain === 'orbitlab.com');
    assert.deepEqual(suggested.suggestedBy, ['onymu']);
    assert.equal(suggested.availabilitySignals[0].source, 'onymu');
    assert.equal(suggested.availability, null);
    assert.doesNotMatch(JSON.stringify(results), /private/);
    const { ranking } = await call('assess_domain_candidates', {
      query: 'orbit', domains: ['orbit.net', 'orbitlab.com', 'skip.net'],
    });
    const statuses = Object.fromEntries(ranking.map((row: any) => [row.domain, row.availabilitySignals[0].status]));
    assert.deepEqual(statuses, { 'orbit.net': 'unavailable', 'orbitlab.com': 'unknown', 'skip.net': 'failed' });
    assert.ok(ranking.every((row: any) => row.availability === null));
  });
  assert.deepEqual(calls[0], { keyword: 'orbit', tlds: ['com'], count: 8 });
  assert.deepEqual(calls.at(-1), { names: ['orbit', 'orbitlab', 'skip'], tlds: ['net', 'com'] });
  assert.ok(requests.every(req => req.url === 'https://onymu.com/api/v1/mcp'));
  assert.ok(requests.filter(req => req.method === 'POST').every(req => req.headers.get('authorization') === 'Bearer fixture'));
});

test('primonym native batch retains source timestamps, checks close alternatives and flags missing names', async () => {
  const urls: string[] = [];
  await withProvider('primonym', req => {
    urls.push(req.url);
    return Response.json({ results: {
      orbitlab: { domains: { com: 'free' }, checked_at: stamp },
      orbit: { domains: { com: 'taken' }, checked_at: stamp, close: { label: 'orbitlab', domains: { com: 'free' } } },
    } });
  }, async call => {
    const { results } = await call('discover_domain_options', brief);
    const option = results.find((row: any) => row.domain === 'orbitlab.com');
    assert.deepEqual(option.suggestedBy, ['primonym']);
    assert.equal(option.availabilitySignals[0].source, 'primonym');
    assert.equal(option.availabilitySignals[0].checkedAt, stamp);
    assert.equal(option.availability, null);
    const { ranking } = await call('assess_domain_candidates', {
      query: 'orbit', domains: ['orbit.com', 'omitted.com', 'orbitlab.com', 'orbit.be'],
    });
    const statuses = Object.fromEntries(ranking.map((row: any) => [row.domain, row.availabilitySignals[0].status]));
    assert.deepEqual(statuses, { 'orbit.com': 'unavailable', 'orbitlab.com': 'unknown', 'omitted.com': 'failed', 'orbit.be': 'unsupported' });
  });
  assert.equal(urls[0], 'https://primonym.com/api/check?names=orbit&tlds=com');
  assert.equal(urls.at(-1), 'https://primonym.com/api/check?names=orbit%2Comitted%2Corbitlab&tlds=com');
});

test('namester returns priced and unpriced listings without raw source metadata', async () => {
  let seen: Request | undefined;
  await withProvider('namester', req => {
    seen = req;
    return Response.json({ code: 0, message: 'OK', data: { view: 'all', ignoredFilters: [], items: [
      { name: 'Orbit.COM', kind: 'auction', priceUsd: 39, source: 'Example', endsAt: stamp },
      { name: 'orbitdemo.com', kind: 'make_offer', priceUsd: null, source: null, endsAt: null },
      { name: 'orbit2.com', kind: 'auction', priceUsd: -1, endsAt: null, source: null },
    ] } });
  }, async call => {
    const { listings, coverage } = await call('search_domain_listings', { query: 'orbit', tlds: ['com'], limit: 3 });
    assert.equal(coverage.partial, true);
    assert.deepEqual(listings.map((r: any) => [r.provider, r.domain, r.price, r.currency, r.upstream]),
      [['namester', 'orbit.com', 39, 'USD', 'Example'], ['namester', 'orbitdemo.com', undefined, 'USD', 'namester']]);
  });
  assert.equal(seen?.headers.get('authorization'), 'Bearer fixture');
  assert.equal(seen?.url, 'https://namester.ai/api/v1/domains?q=orbit&view=all&pageSize=25&tld=com');
});

test('pendingdelete restricts MCP status searches to pinned page links and never follows returned links', async () => {
  const calls: string[] = [];
  const peer = mockMcp({
    search_domains(args) {
      calls.push(args.status);
      return { table: ['https://pendingdelete.net/domain/orbitlab.com', 'https://other.example/domain/orbit.com',
        'https://pendingdelete.net/domain/notwanted.com', 'https://pendingdelete.net/domain/orbitlab.io'] };
    },
  }, { search_domains: { type: 'object', properties: { status: {}, keyword: {}, match: {}, limit: {}, extensions: {} } } });
  const visited = new Set<string>();
  await withProvider('pendingdelete', req => { visited.add(req.url); return peer(req); }, async call => {
    const { listings } = await call('search_domain_listings', { query: 'orbit', tlds: ['com'] });
    assert.deepEqual(listings.map((r: any) => [r.domain, r.kind, r.provider]), [['orbitlab.com', 'pending delete', 'pendingdelete']]);
    const { results } = await call('discover_domain_options', brief);
    const option = results.find((row: any) => row.domain === 'orbitlab.com');
    assert.deepEqual(option.suggestedBy, ['pendingdelete']);
    assert.equal(option.availability, null);
  });
  assert.deepEqual(calls, ['pending_delete', 'available']);
  assert.deepEqual([...visited], ['https://mcp.pendingdelete.net/mcp']);
});

test('pendingdelete local snapshot uses no network', async () => {
  const file = join(tmpdir(), randomUUID() + '.txt');
  try {
    await writeFile(file, 'OrbitLab.com\nother.com\nOrbitLab.io\n');
    let calls = 0;
    await withProvider('pendingdelete', () => { calls++; throw new Error(); }, async call => {
      const { listings } = await call('search_domain_listings', { query: 'orbit', tlds: ['com'] });
      assert.deepEqual(listings.map((r: any) => r.domain), ['orbitlab.com']);
      assert.equal(listings[0].provider, 'pendingdelete');
    }, { PENDINGDELETE_FILE: file });
    assert.equal(calls, 0);
  } finally {
    await rm(file, { force: true });
  }
});

test('drop-radar matches reordered observations and reports zone removals separately', async () => {
  const requests: Request[] = [];
  await withProvider('drop-radar', req => {
    requests.push(req);
    if (req.method === 'GET') return Response.json({ ok: true, data: {
      status: 'observed', matches: [{ domain: 'coffee.ee', source_observed_at: stamp }],
    } });
    const observed_at = new Date().toISOString();
    return Response.json({ ok: true, data: { rows: [
      { domain: 'second.fr', registration_status: 'not_found', registration_evidence: { source: 'RDAP', freshness: 'fresh', observed_at } },
      { domain: 'FIRST.COM.', registration_status: 'registered', registration_evidence: { source: 'RDAP', freshness: 'fresh', observed_at } },
    ] } });
  }, async call => {
    const { ranking } = await call('assess_domain_candidates', { query: 'coffee', domains: ['first.com', 'second.fr', 'missing.net'] });
    assert.deepEqual(Object.fromEntries(ranking.map((r: any) => [r.domain, r.availability])),
      { 'first.com': false, 'second.fr': null, 'missing.net': null });
    assert.ok(ranking.every((r: any) => r.availabilitySignals[0].source === 'drop-radar'));
    const { listings } = await call('search_domain_listings', { query: 'coffee', tlds: ['ee'] });
    assert.deepEqual(listings.map((r: any) => [r.domain, r.kind, r.provider]), [['coffee.ee', 'zone removal', 'drop-radar']]);
  });
  assert.equal(requests[0].headers.get('authorization'), 'Bearer fixture');
  assert.equal(requests[0].url, 'https://consensus-protocol-v4.org/v1/drops/candidate-review');
  assert.deepEqual(await requests[0].json(), { candidates: [{ domain: 'first.com' }, { domain: 'second.fr' }, { domain: 'missing.net' }] });
  assert.equal(requests[1].url, 'https://consensus-protocol-v4.org/v1/drops/search?niche=coffee&min_grade=ANY&limit=20');
});

test('ee-domains filters one bounded daily feed locally and never submits the keyword', async () => {
  const urls: string[] = [];
  const now = String(Math.floor(Date.now() / 1000));
  await withProvider('ee-domains', req => {
    urls.push(req.url);
    return Response.json(req.url.endsWith('last-update.json') ? [now] : ['Orbit.ee.', 'other.ee', 'orbit.ee', 'orbit.fr']);
  }, async call => {
    const { listings } = await call('search_domain_listings', { query: 'orbit', tlds: ['ee'] });
    assert.deepEqual(listings.map((r: any) => [r.domain, r.kind, r.provider]), [['orbit.ee', 'zone removal', 'ee-domains']]);
    assert.equal(listings[0].asOf, new Date(Number(now) * 1000).toISOString());
  });
  assert.deepEqual(urls, ['last-update.json', 'deleted.json', 'last-update.json'].map(name =>
    'https://ee-domains.sqroot.eu/lists/' + name));
});

test('namester deletion event suggestions need independent verification', async () => {
  let seen: Request | undefined;
  await withProvider('namester', req => {
    seen = req;
    return Response.json({ code: 0, message: 'OK', data: { view: 'deleted', ignoredFilters: [],
      items: [{ name: 'orbitlab.com', kind: null, source: null, priceUsd: null, endsAt: null }] } });
  }, async call => {
    const { results } = await call('discover_domain_options', brief);
    const option = results.find((row: any) => row.domain === 'orbitlab.com');
    assert.deepEqual(option.suggestedBy, ['namester']);
    assert.equal(option.availability, null);
  });
  assert.equal(seen?.url, 'https://namester.ai/api/v1/domains?q=orbit&view=deleted&pageSize=25&tld=com');
});

test('afnic-open-data only exposes withdrawals from an operator-pinned File A snapshot', async () => {
  const path = join(tmpdir(), randomUUID() + '.csv');
  try {
    await writeFile(path, '\uFEFFNom de domaine;Other;Date de retrait du WHOIS\r\n' +
      'orbit.fr;private;\r\n"orbitlab.fr";private;03-09-2026\r\nnotorbit.com;private;03-09-2026');
    let calls = 0;
    await withProvider('afnic-open-data', () => { calls++; throw new Error(); }, async call => {
      const { listings } = await call('search_domain_listings', { query: 'orbit', tlds: ['fr'] });
      assert.deepEqual(listings.map((r: any) => [r.domain, r.provider, r.asOf]), [['orbitlab.fr', 'afnic-open-data', '2026-09-03']]);
      assert.doesNotMatch(JSON.stringify(listings), /private/);
    }, { AFNIC_FILE_A: path });
    assert.equal(calls, 0);
  } finally {
    await rm(path, { force: true });
  }
});

for (const [id, env, extension] of [['nicsell', 'NICSELL_FILE', 'de'], ['maxdom', 'MAXDOM_FILE', 'fr']]) {
  test(id + ' uses the authorized local domain column only', async () => {
    const path = join(tmpdir(), randomUUID() + '.txt');
    try {
      await writeFile(path, ['Example.' + extension, 'Orbit.' + extension, 'Orbit.' + extension, 'Orbit.io'].join('\n'));
      let calls = 0;
      await withProvider(id, () => { calls++; throw new Error(); }, async call => {
        const { listings } = await call('search_domain_listings', { query: 'orbit', tlds: [extension] });
        assert.deepEqual(listings.map((row: any) => [row.provider, row.domain, row.price]),
          [[id, 'orbit.' + extension, undefined]]);
      }, { [env]: path });
      assert.equal(calls, 0);
    } finally {
      await rm(path, { force: true });
    }
  });
}

test('missing market credentials and disabled metering prevent upstream requests', async () => {
  let requests = 0;
  for (const [id, key] of [['onymu', 'ONYMU_API_KEY'], ['ex2-account', 'EX2_API_TOKEN'],
    ['namester', 'NAMESTER_API_KEY'], ['drop-radar', 'DROP_RADAR_MCP_API_KEY']]) {
    await withProvider(id, () => { requests++; throw new Error(); }, async call => {
      await call('compare_domain_prices', { domain: 'orbit.com' });
      await call('discover_domain_options', brief);
      await call('search_domain_listings', { query: 'orbit' });
    }, { [key]: undefined });
  }
  await withProvider('namester', () => { requests++; throw new Error(); }, async call => {
    const { listings, coverage } = await call('search_domain_listings', { query: 'orbit' });
    assert.equal(listings.length, 0);
    assert.equal(coverage.partial, true);
  }, { DOMAIN_METERED_PROVIDERS: '' });
  assert.equal(requests, 0);
});

test('marketplace failures retain retry windows and do not surface response or transport secrets', async () => {
  let requests = 0;
  await withProvider('namester', () => {
    requests++;
    return new Response('private', { status: 429, headers: { 'Retry-After': '60' } });
  }, async call => {
    for (let i = 0; i < 2; i++) {
      const { coverage } = await call('search_domain_listings', { query: 'orbit' });
      assert.equal(coverage.issues[0].httpStatus, 429);
      assert.doesNotMatch(JSON.stringify(coverage), /private|orbit|fixture/i);
    }
  });
  assert.equal(requests, 1);
});
