import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { mockMcp } from './fixtures/mcp/mock.js';
import { withProvider } from './helpers.js';

// Synthetic rows for the published search schemas linked from
// docs/providers/directories.json. No customer searches or captured sessions.
const compare = 'compare_domain_prices';
const assess = 'assess_domain_candidates';
const discover = 'discover_domain_options';
const resale = 'search_domain_listings';
const brief = { query: 'sample', tlds: ['com'], maxBaseNames: 1, maxResults: 3, includeUnavailable: true };

test('directory replay receipts account for every queued ID, active TLD and retained MCP name', () => {
  const snapshot = JSON.parse(readFileSync('docs/sources/directories.json', 'utf8'));
  const lines = readFileSync(snapshot.queue, 'utf8').replaceAll('\r\n', '\n');
  assert.equal(createHash('sha256').update(lines).digest('hex'), snapshot.queueSha256);
  const rows = lines.trim().split('\n').map(line => JSON.parse(line));
  for (const [source, count] of Object.entries(snapshot.queueRows)) {
    assert.equal(rows.filter(row => row.source === source).length, count);
  }
  const ids = rows.flatMap(row => row.ianaIds ?? []);
  assert.equal(ids.length, new Set(ids).size);
  assert.equal(ids.length, snapshot.icann.uniqueIds + snapshot.icann.ianaAccreditedOnly.length);
  assert.equal(ids.length, snapshot.iana.byStatus.Accredited + snapshot.icann.icannOnly.length);
  const extensions = rows.flatMap(row => row.tlds ?? []);
  const kinds = snapshot.root.byStatusAndType;
  assert.equal(extensions.length, new Set(extensions).size);
  assert.equal(extensions.length, kinds['active generic'] + kinds['active country-code']);
  const count = (rdap: string) => rows.filter(row => row.rdap === rdap).flatMap(row => row.tlds).length;
  assert.equal(count('https'), snapshot.rdap.activeWithHttps);
  assert.equal(count('missing'), snapshot.rdap.activeWithoutRdap);
  assert.equal(count('http-only'), extensions.length - count('missing') - count('https'));
  const names = rows.filter(row => row.source === 'mcp').map(row => row.name);
  assert.equal(names.length, new Set(names).size);
  const { mcp, mcpScan } = snapshot;
  assert.equal(mcp.retained + (mcpScan?.added ?? 0), names.length);
  assert.equal(mcp.rows, mcp.distinctNames + mcp.repeatedRows);
  assert.equal(mcp.rows, Object.values(mcp.queries).flat().reduce((n: number, page: any) => n + page.rows, 0));
  if (mcpScan) {
    assert.equal(mcpScan.rows, mcpScan.blocks.reduce((n: number, block: any) => n + block.rows, 0));
    assert.equal(mcpScan.complete, mcpScan.blocks.at(-1).nextCursor === null);
  }
});

test('BorealHost GET preserves CAD estimate and never contacts the quote or registration endpoint', async () => {
  const seen: Request[] = [];
  await withProvider('borealhost', async req => {
    seen.push(req);
    return Response.json({ ok: true, data: {
      domain: 'SAMPLE.com.', available: true, registration_estimate_cad: '26.50', total_cad: null,
      quote_required: true, price_cad_includes_privacy: false,
    } });
  }, async call => {
    const { comparison: result } = await call(compare, { domain: 'sample.com' });
    assert.equal(seen.length, 1);
    assert.equal(seen[0].method, 'GET');
    assert.equal(seen[0].url, 'https://borealhost.ai/api/v1/domains/search/?domain=sample.com');
    assert.equal(seen[0].headers.get('Authorization'), 'Bearer fixture');
    assert.equal(result.availabilitySignals[0].source, 'borealhost');
    assert.equal(result.consensusAvailable, null);
    assert.equal(result.quotes[0].registrar, 'borealhost');
    assert.equal(result.quotes[0].reportedAmount, 26.5);
    assert.equal(result.quotes[0].currency, 'CAD');
    assert.equal(result.quotes[0].exact, false);
    assert.equal(result.cheapestQuote, null);
  });
});

test('domhaul prices a whole term separately from estimates and valuations, only on explicit names', async () => {
  const calls: string[][] = [];
  const mock = mockMcp({
    check_domains({ domains }) {
      calls.push(domains);
      return {
        summary: 'data only',
        results: [
          { domain: 'SAMPLE.net', available: false, registrar: 'registrar', brandability: 10 },
          { domain: 'sample.com', available: true, price_usd: 18, term_years: 1, price_source: 'checkout',
            sold_here: true, est_value_usd: 10_000, brandability: 90 },
        ],
      };
    },
    get_tld_prices({ tlds }) {
      calls.push(tlds);
      return { prices: [{ tld: '.net', first_year_usd: 12 }] };
    },
  });
  await withProvider('domhaul', mock, async call => {
    const { ranking } = await call(assess, { query: 'sample', domains: ['sample.com', 'sample.net'] });
    assert.deepEqual(calls, [['sample.com', 'sample.net'], ['net']]);
    const com = ranking.find((row: any) => row.domain === 'sample.com');
    const net = ranking.find((row: any) => row.domain === 'sample.net');
    assert.equal(com.quotes[0].registrar, 'domhaul');
    assert.equal(com.quotes[0].exact, true);
    assert.equal(com.quotes[0].totalInitialCost, 18);
    assert.equal(com.availability, null);
    assert.equal(com.cheapestQuote, null);
    assert.equal(net.quotes[0].registrar, 'domhaul');
    assert.equal(net.quotes[0].seller, 'Namecheap');
    assert.equal(net.quotes[0].registrationCost, 12);
    assert.equal(net.quotes[0].exact, false);
    assert.equal(net.availabilitySignals[0].source, 'domhaul');
    assert.equal(net.availability, false);
  });
});

test('GetNameDot key uses REST, retains premium uncertainty and tolerates a truncated batch', async () => {
  const seen: Request[] = [];
  const stamp = new Date().toISOString();
  await withProvider('getnamedot', async req => {
    seen.push(req);
    return Response.json({ results: [
      { domain: 'sample.org', status: 'available', source: 'dns', checked_at: stamp, available: true },
      { domain: 'sample.info', status: 'unknown', source: 'reserved', checked_at: stamp },
      { domain: 'sample.net', status: 'available', source: 'registry_rdap', checked_at: stamp, premium: true },
      { domain: 'sample.com', status: 'available', source: 'registry_rdap', checked_at: stamp,
        available: true, premium: false,
        price: { currency: 'USD', first_year: 10.8, renewal: 24, transfer: 18, min_years: 1 } },
    ] });
  }, async call => {
    const domains = ['sample.com', 'sample.net', 'sample.dev', 'sample.org', 'sample.info'];
    const { ranking, coverage } = await call(assess, { query: 'sample', domains });
    assert.equal(seen.length, 1);
    assert.equal(seen[0].method, 'GET');
    const url = new URL(seen[0].url);
    assert.equal(url.origin + url.pathname, 'https://getnamedot.com/api/v1/check');
    assert.equal(url.searchParams.get('domains'), domains.join(','));
    assert.equal(seen[0].headers.get('X-API-Key'), 'fixture');
    assert.equal(coverage.partial, true);
    const com = ranking.find((row: any) => row.domain === 'sample.com');
    assert.equal(com.availabilitySignals[0].source, 'getnamedot');
    assert.equal(com.availabilitySignals[0].checkedAt, stamp);
    assert.equal(com.availability, null);
    assert.equal(com.quotes[0].registrar, 'getnamedot');
    assert.equal(com.quotes[0].registrationCost, 10.8);
    assert.equal(com.quotes[0].transferCost, 18);
    assert.equal(com.quotes[0].exact, false);
    assert.equal(ranking.find((row: any) => row.domain === 'sample.net').quotes.length, 0);
    assert.equal(ranking.find((row: any) => row.domain === 'sample.dev').status, 'failed');
    const dns = ranking.find((row: any) => row.domain === 'sample.org').availabilitySignals[0];
    assert.equal(dns.upstream, 'dns');
    assert.equal(dns.available, null);
    const reservation = ranking.find((row: any) => row.domain === 'sample.info').availabilitySignals[0];
    assert.equal(reservation.upstream, 'getnamedot');
    assert.equal(reservation.checkedAt, stamp);
    assert.equal(reservation.status, 'reserved');
  }, { GETNAMEDOT_API_KEY: 'fixture' });
});

test('GetNameDot anonymous MCP suggestions are checked, and auctions stay in listings', async () => {
  const calls: unknown[] = [];
  const mock = mockMcp({
    suggest_domains(input) {
      calls.push(input);
      return JSON.stringify([{ domain: 'checks.com' }, { domain: 'https://invalid.example/' }]);
    },
    check_domains({ domains }) {
      calls.push(domains);
      return { results: domains.map((domain: string) => ({
        domain, status: domain === 'checks.com' ? 'registered' : 'auction', source: 'rdap',
        available: false, auction: { ends_at: '2030-01-02T03:04:05Z' },
      })) };
    },
  });
  await withProvider('getnamedot', mock, async call => {
    const { results } = await call(discover, brief);
    const row = results.find((x: any) => x.domain === 'checks.com');
    assert.deepEqual(calls[0], { query: 'sample', tlds: ['com'], count: 3 });
    assert.deepEqual(calls[1], ['checks.com', 'sample.com']);
    assert.deepEqual(row.suggestedBy, ['getnamedot']);
    assert.equal(row.availability, false);
    const { listings } = await call(resale, { query: 'sample.com' });
    assert.equal(listings[0].provider, 'getnamedot');
    assert.equal(listings[0].kind, 'auction');
    assert.equal(listings[0].endsAt, '2030-01-02T03:04:05Z');
  });
});

test('NameBeta preserves multiple sellers and Unicode echoes, and filters unsupported records', async () => {
  const calls: unknown[] = [];
  const now = new Date().toISOString();
  await withProvider('namebeta', async req => {
    calls.push([req.method, req.url, req.headers.get('Authorization')]);
    if (req.method === 'POST') {
      calls.push(await req.json());
      return Response.json({ results: [
        { domain: 'second.com', error: { code: 'not_registrable' } },
        { domain: 'café.com', status: 'available', checked_at: now },
      ] });
    }
    return Response.json({ tld: 'com', currency: 'EUR', prices: [
      { registrar: { slug: 'one.example' }, registration: '9.20', renewal: '15.99', promo: { discount: 20 } },
      { registrar: { slug: 'two.example' }, registration: '13', renewal: null },
      { registrar: { slug: 'three.example' }, registration: 'NaN', renewal: null },
    ] });
  }, async call => {
    const { ranking } = await call(assess, { query: 'coffee', domains: ['café.com', 'second.com'] });
    assert.deepEqual(calls, [
      ['POST', 'https://api.namebeta.com/v1/domains/availability', 'Bearer fixture'],
      { domains: ['xn--caf-dma.com', 'second.com'] },
      ['GET', 'https://api.namebeta.com/v1/tlds/com/prices', 'Bearer fixture'],
    ]);
    const first = ranking.find((row: any) => row.domain === 'xn--caf-dma.com');
    assert.equal(first.availability, null);
    assert.equal(first.availabilitySignals[0].source, 'namebeta');
    assert.equal(first.availabilitySignals[0].checkedAt, now);
    assert.equal(first.quotes.length, 2);
    assert.equal(first.quotes[0].registrar, 'namebeta');
    assert.equal(first.quotes[0].seller, 'one.example');
    assert.equal(first.quotes[0].registrationCost, 9.2);
    assert.equal(first.quotes[0].currency, 'EUR');
    assert.equal(first.quotes[0].exact, false);
    assert.equal(first.quotes[1].renewalCost, undefined);
    assert.equal(ranking.find((row: any) => row.domain === 'second.com').status, 'unsupported');
  });
});

test('NameBeta MCP suggestions and for-sale statuses never grant availability', async () => {
  const calls: unknown[] = [];
  const mock = mockMcp({
    suggest_domains(input) {
      calls.push(input);
      return { query: input.query, results: ['checkme.com'] };
    },
    check_availability(input) {
      calls.push(input);
      return { results: [
        { domain: 'sample.com', status: 'forsale' }, { domain: 'sample.net', status: 'taken' },
        { domain: 'other.com', status: 'forsale' },
      ] };
    },
  });
  await withProvider('namebeta', async req => {
    if (req.url.endsWith('/mcp')) {
      if (req.headers.get('Authorization') !== 'Bearer fixture') return new Response(null, { status: 401 });
      return mock(req);
    }
    if (req.method === 'GET') return Response.json({ prices: [], tld: 'com', currency: 'USD' });
    const { domains } = await req.json() as any;
    return Response.json({ results: domains.map((domain: string) =>
      ({ domain, status: 'available', checked_at: new Date().toISOString() })) });
  }, async call => {
    const { results } = await call(discover, brief);
    const row = results.find((x: any) => x.domain === 'checkme.com');
    assert.deepEqual(row.suggestedBy, ['namebeta']);
    assert.equal(row.availability, null);
    const { listings } = await call(resale, { query: 'sample' });
    assert.deepEqual(calls, [{ query: 'sample' }, { domains: ['sample'] }]);
    assert.equal(listings.length, 1);
    assert.equal(listings[0].provider, 'namebeta');
    assert.equal(listings[0].domain, 'sample.com');
    await call(resale, { query: '-invalid-' });
    assert.equal(calls.length, 2);
  });
});

test('NameStation live, free list, discovery and aftermarket charge boundaries', async () => {
  const calls: [string, any][] = [];
  let indexed = false;
  await withProvider('namestation', async req => {
    if (req.method !== 'POST' || req.headers.get('Authorization') !== 'Bearer fixture' ||
        !req.url.startsWith('https://api.namestation.com/v1/domains/')) return new Response(null, { status: 403 });
    const op = req.url.split('/').at(-1)!;
    const input = await req.json() as any;
    calls.push([op, input]);
    const sold = { domain: 'name.com', status: 'for_sale', price: 250, currency: 'EUR', available: false };
    const names = op === 'aftermarket' ? [sold] : (input.domains ?? ['samplebox.com']).map((domain: string) =>
      domain === 'name.com' ? sold : { domain, status: 'available', available: true });
    return Response.json({ ok: true, status: 'ok', data: { names, check: indexed ? 'registry_list' : undefined } });
  }, async call => {
    const { ranking } = await call(assess, { query: 'name', domains: ['name.com', 'sample.com'] });
    const row = ranking.find((x: any) => x.domain === 'sample.com');
    assert.equal(row.availabilitySignals[0].source, 'namestation');
    assert.equal(row.availability, true);
    assert.equal(ranking.find((x: any) => x.domain === 'name.com').quotes.length, 0);
    assert.deepEqual(calls[0], ['check', { domains: ['name.com', 'sample.com'], include_for_sale: false }]);
    const { listings } = await call(resale, { query: 'name', tlds: ['com'], limit: 5 });
    assert.deepEqual(calls[1], ['aftermarket', { keyword: 'name', extension: '.com', count: 5 }]);
    assert.equal(listings[0].provider, 'namestation');
    assert.equal(listings[0].price, 250);
    assert.equal(listings[0].currency, 'EUR');
    indexed = true;
    const { results } = await call(discover, brief);
    assert.deepEqual(calls[2], ['find', { description: 'sample', extensions: ['.com'], count: 3 }]);
    const idea = results.find((x: any) => x.domain === 'samplebox.com');
    assert.deepEqual(idea.suggestedBy, ['namestation']);
    assert.equal(idea.availability, null);
    assert.equal(idea.availabilitySignals[0].evidence, 'indexed');
    await call(discover, { ...brief, query: 'taken.com' });
    assert.deepEqual(calls[4], ['alternatives', { domain: 'taken.com', extension: '.com', count: 3 }]);
  });
});

test('NameStation paid access fails closed before any request', async () => {
  let count = 0;
  await withProvider('namestation', () => { count++; return Response.json({}); }, async call => {
    await call(discover, brief);
    await call(resale, { query: 'sample' });
    await call(compare, { domain: 'sample.com' });
    assert.equal(count, 0);
  }, { DOMAIN_METERED_PROVIDERS: '' });
});

test('ZoneProof single availability and paid WHOIS batch remain indirect', async () => {
  const seen: unknown[] = [];
  const stamp = new Date().toISOString();
  await withProvider('zoneproof', async req => {
    seen.push([req.method, req.url, req.headers.get('authorization')]);
    if (req.method === 'GET') return Response.json({
      domain: 'sample.com', source: 'rdap', status: 'inactive', available: true, checked_at: stamp,
    });
    seen.push(await req.json());
    return Response.json({ results: [
      { query: 'sample.net', ok: true, result: {
        source: 'whois', fetched_at: stamp, registered: true, domain: { domain: 'SAMPLE.NET' },
      } },
      { query: 'sample.dev', ok: true, result: {
        source: 'whois', fetched_at: stamp, registered: true, domain: { domain: 'wrong.dev' },
      } },
      { query: 'sample.com', ok: true, result: {
        source: 'rdap', fetched_at: stamp, registered: false, domain: { domain: 'sample.com' },
      } },
    ] });
  }, async call => {
    const result = await call(compare, { domain: 'sample.com' });
    assert.equal(result.comparison.consensusAvailable, null);
    const domains = ['sample.com', 'sample.net', 'sample.dev'];
    const { ranking, coverage } = await call(assess, { query: 'sample', domains });
    const row = ranking.find((r: any) => r.domain === 'sample.net');
    assert.equal(row.availabilitySignals[0].source, 'zoneproof');
    assert.equal(row.availabilitySignals[0].upstream, 'whois');
    assert.equal(row.availability, false);
    assert.equal(ranking.find((r: any) => r.domain === 'sample.dev').status, 'failed');
    assert.equal(coverage.partial, true);
    assert.deepEqual(seen, [
      ['GET', 'https://zoneproof.creasework.com/v1/availability/sample.com', 'Bearer fixture'],
      ['POST', 'https://zoneproof.creasework.com/v1/bulk', 'Bearer fixture'], { domains },
    ]);
  });
});

test('NetAPI recent registration hints credit the source and never count as registry checks', async () => {
  const seen: any[] = [];
  const reply = async (req: Request) => {
    const url = new URL(req.url);
    const args = Object.fromEntries(url.searchParams);
    seen.push([req.method, url.origin + url.pathname, args, req.headers.get('authorization')]);
    if (args.method === 'search-new') return Response.json({
      results: [{ domain: 'samplekit.com', added_on: '2026-12-27', tld: 'com' }],
    });
    return Response.json({ domain: args.domain, found: true, registered_on: '2026-12-22', whois_checked_on: '2026-12-24' });
  };
  await withProvider('netapi', reply, async call => {
    const { results } = await call(discover, brief);
    const idea = results.find((r: any) => r.domain === 'samplekit.com');
    assert.deepEqual(idea.suggestedBy, ['netapi']);
    assert.deepEqual(idea.suggestionCredits, [{ provider: 'netapi', url: 'https://netapi.com/' }]);
    assert.deepEqual(seen, [['GET', 'https://netapi.com/api-json/', {
      method: 'search-new', q: 'sample', days: '7', limit: '3', tld: 'com',
    }, null]]);
  }, { NETAPI_TOKEN: undefined });
  await withProvider('netapi', reply, async call => {
    const { comparison } = await call(compare, { domain: 'sample.com' });
    assert.equal(comparison.availabilitySignals[0].source, 'netapi');
    assert.equal(comparison.availabilitySignals[0].evidence, 'indexed');
    assert.equal(comparison.consensusAvailable, null);
    assert.deepEqual(seen[1], ['GET', 'https://netapi.com/api-json/',
      { method: 'lookup-domain', domain: 'sample.com' }, 'Bearer fixture']);
  });
});

test('NetAPI operator-selected daily deletion list keeps the brief local', async () => {
  const file = join(tmpdir(), 'netapi-' + randomUUID() + '.txt');
  writeFileSync(file, 'samples.com\nsamples.net\nother.com\n', { flag: 'wx', mode: 0o600 });
  let calls = 0;
  try {
    await withProvider('netapi', () => { calls++; return Response.json({}); }, async call => {
      const { results } = await call(discover, brief);
      const matched = results.filter((r: any) => r.suggestedBy.includes('netapi'));
      assert.deepEqual(matched.map((r: any) => r.domain), ['samples.com']);
      assert.equal(matched[0].availability, null);
      assert.equal(calls, 0);
    }, { NETAPI_TOKEN: undefined, NETAPI_DELETED_FILE: file });
  } finally {
    unlinkSync(file);
  }
});

test('Scopeweb keeps a quoted term distinct from an RDAP observation and TLD estimate', async () => {
  const seen: any[] = [];
  await withProvider('scopeweb', async req => {
    const args = await req.json() as any;
    seen.push([req.url, args, req.headers.get('authorization')]);
    if (req.url.endsWith('/quote')) return Response.json({
      domain: args.domain, quotable: true, total_cents: 3040, renewal_cents: 3400,
      confirm_url: 'https://never-follow.example/',
    });
    if (req.url.endsWith('/browse')) return Response.json({ query: 'sample', scan_id: 'x',
      results: [{ domain: 'samplebox.com', classification: 'unprobed' }] });
    return Response.json({ results: args.domains.map((domain: string) => ({
      domain, registered: false, classification: 'unregistered', tld_base_price_usd: 14,
    })) });
  }, async call => {
    const { results } = await call(discover, brief);
    const idea = results.find((r: any) => r.domain === 'samplebox.com');
    assert.deepEqual(idea.suggestedBy, ['scopeweb']);
    assert.equal(idea.availabilitySignals[0].source, 'scopeweb');
    assert.equal(idea.quotes[0].reportedAmount, 14);
    assert.equal(idea.quotes[0].exact, false);
    const { comparison } = await call(compare, { domain: 'sample.com' });
    assert.equal(comparison.quotes[0].currency, 'UNKNOWN');
    assert.equal(comparison.quotes[0].exact, true);
    assert.equal(comparison.quotes[0].totalInitialCost, 30.4);
    assert.equal(comparison.quotes[0].renewalTermCost, 34);
    assert.equal(comparison.cheapestQuote, null);
    assert.equal(comparison.consensusAvailable, null);
    assert.deepEqual(seen, [
      ['https://api.scopeweb.io/browse', { query: 'sample', tlds: ['com'], limit: 3 }, 'Bearer fixture'],
      ['https://api.scopeweb.io/scan/live', { domains: ['samplebox.com', 'sample.com'] }, 'Bearer fixture'],
      ['https://api.scopeweb.io/scan/live', { domains: ['sample.com'] }, 'Bearer fixture'],
      ['https://api.scopeweb.io/quote', { domain: 'sample.com' }, 'Bearer fixture'],
    ]);
  }, { SCOPEWEB_API_TOKEN: 'fixture' });
});

test('Zonewright confirms only affirmative can_register and availability pairs', async () => {
  const seen: any[] = [];
  await withProvider('zonewright', async req => {
    seen.push([req.method, req.url, await req.json(), req.headers.has('authorization')]);
    if (req.url.endsWith('/search_names')) return Response.json([{ domain: 'samplebox.com' }, { domain: 'other.com' }]);
    return Response.json({ results: [
      { domain: 'other.com', availability: 'taken', can_register: false },
      { domain: 'sample.com', availability: 'available', can_register: false },
      { domain: 'samplebox.com', availability: 'available', can_register: true },
    ] });
  }, async call => {
    const { results } = await call(discover, brief);
    const idea = results.find((r: any) => r.domain === 'samplebox.com');
    assert.deepEqual(idea.suggestedBy, ['zonewright']);
    assert.equal(idea.availabilitySignals[0].source, 'zonewright');
    assert.equal(idea.availability, true);
    assert.equal(results.find((r: any) => r.domain === 'other.com').availability, false);
    assert.equal(results.find((r: any) => r.domain === 'sample.com').status, 'failed');
    assert.deepEqual(seen, [
      ['POST', 'https://zonewright.dev/v1/search_names', { keywords: 'sample', tlds: ['com'], limit: 3 }, false],
      ['POST', 'https://zonewright.dev/v1/check_domains', { domains: ['samplebox.com', 'sample.com', 'other.com'] }, false],
    ]);
  });
});

test('Galon reads authorized jobs, pins poll IDs, retains lookup estimate when the quote fails', async () => {
  const project = '4d87f6b7-bca9-4d8f-b9a2-49a2302678ad';
  const seen: string[] = [];
  const keys = new Set<string>();
  const args: any[] = [];
  let wrongId = false;
  let type = '';
  await withProvider('galon', async req => {
    if (req.headers.get('authorization') !== 'Bearer fixture' || !req.url.startsWith('https://api.galon.ai/v1/')) {
      return new Response(null, { status: 401 });
    }
    const path = new URL(req.url).pathname;
    seen.push(path);
    if (path === '/v1/tools') return Response.json({ environment: 'live', project_id: project,
      tools: [{ id: 'domain.lookup' }, { id: 'domain.quote' }] });
    if (path === '/v1/jobs' && req.method === 'POST') {
      keys.add(req.headers.get('idempotency-key')!);
      const input = await req.json() as any;
      type = input.type;
      args.push(input);
      return Response.json({ job: { id: 'fixture', type, project_id: project, final: false,
        status: 'queued', links: { self: 'https://untrusted.example/' } } }, { status: 202 });
    }
    const quote = type === 'domain.quote';
    return Response.json({ job: {
      id: quote && wrongId ? 'other' : 'fixture', type, project_id: project, status: 'succeeded',
      final: true, completed_at: new Date().toISOString(), result: {
        available: true, sale_price: { currency: 'USD', amount_minor: quote ? 2221 : 2240 },
      },
    } });
  }, async call => {
    const { comparison } = await call(compare, { domain: 'sample.com' });
    assert.equal(comparison.availabilitySignals[0].source, 'galon');
    assert.equal(comparison.consensusAvailable, true);
    assert.equal(comparison.cheapestQuote.registrationCost, 22.21);
    assert.equal(comparison.cheapestQuote.registrar, 'galon');
    assert.deepEqual(seen, ['/v1/tools', '/v1/jobs', '/v1/jobs/fixture', '/v1/jobs', '/v1/jobs/fixture']);
    assert.deepEqual(args, [
      { type: 'domain.lookup', input: { domain: 'sample.com' } },
      { type: 'domain.quote', input: { domain: 'sample.com', operation: 'create', period: 1 } },
    ]);
    assert.equal(keys.size, 2);
    wrongId = true;
    const next = await call(compare, { domain: 'other.com' });
    assert.equal(next.comparison.quotes[0].exact, false);
    assert.equal(next.comparison.quotes[0].reportedAmount, 22.4);
    assert.equal(next.comparison.cheapestQuote, null);
    assert.equal(next.coverage.partial, true);
  });
});
