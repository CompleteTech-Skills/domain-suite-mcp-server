// Synthetic fixtures shaped after operator APIs, official SDK source and tool
// schemas linked per adapter in docs/providers/mcp-oss.json. All I/O is mocked.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withProvider } from './helpers.js';
import { mockMcp } from './fixtures/mcp/mock.js';

const sample = 'sample.com';
const suggest = { query: 'sample', tlds: ['com'], maxResults: 6, maxBaseNames: 1, shareBrief: true };
const find = (rows: any[], domain: string) => rows.find(row => row.domain === domain);
const signal = (rows: any[], domain: string) => find(rows, domain).availabilitySignals[0];

test('Remotify REST matches by input, separates DNS and RDAP, preserves misses', async () => {
  const domains = [sample, 'second.net', 'third.io'];
  let observed;
  await withProvider('remotify', async req => {
    observed = [req.url, req.method, req.headers.get('authorization'), await req.json()];
    return Response.json({ results: [
      { input: 'SECOND.NET.', status: 'registered', decided_by: 'dns' },
      { input: 'sample.com', status: 'available', decided_by: 'rdap' },
    ] });
  }, async call => {
    const { ranking, coverage } = await call('assess_domain_candidates', { domains, query: 'sample' });
    assert.equal(coverage.partial, true);
    assert.equal(signal(ranking, 'third.io').status, 'failed');
    assert.equal(signal(ranking, 'second.net').evidence, 'dns');
    assert.equal(signal(ranking, sample).source, 'remotify');
    assert.ok(ranking.every((row: any) => row.availability === null));
  }, { DOMAIN_DISCOVERY_API_KEY: 'fixture' });
  assert.deepEqual(observed, ['https://domain-discovery.remotify.run/v1/check', 'POST', 'Bearer fixture', { domains }]);
});

for (const id of ['domainroc', 'namepopo']) {
  test(id + ' keeps USDT previews out of registration rankings', async () => {
    let url;
    await withProvider(id, req => {
      url = req.url;
      return Response.json({ domain: sample, status: 'premium', available: true, flow: 'instant',
        price: { total_usdt: '13.986' } });
    }, async call => {
      const { comparison: c } = await call('compare_domain_prices', { domain: sample });
      assert.equal(c.consensusAvailable, null);
      assert.equal(c.cheapestQuote, null);
      assert.equal(c.availabilitySignals[0].source, id);
      assert.equal(c.quotes[0].registrar, id);
      assert.equal(c.quotes[0].currency, 'USDT');
      assert.equal(c.quotes[0].exact, false);
      assert.equal(c.quotes[0].registrationCost, 13.986);
      assert.equal(c.quotes[0].premium, true);
    });
    assert.equal(url, 'https://www.' + id + '.com/api/public/domains/check?domain=sample.com');
  });
}

test('TLDMint returns ideas only, including no unchecked DNS claim', async () => {
  let url;
  await withProvider('tldmint', req => {
    url = req.url;
    return Response.json({ results: [{ domain: 'samplify.com' }, { domain: 'samplify.net' }] });
  }, async call => {
    const { results } = await call('discover_domain_options', suggest);
    assert.deepEqual(find(results, 'samplify.com').suggestedBy, ['tldmint']);
    assert.equal(find(results, 'samplify.com').availability, null);
    assert.equal(find(results, 'samplify.net'), undefined);
  });
  assert.equal(url, 'https://tldmint.com/api/generate?q=sample&mode=saas-ai&availableOnly=true');
});

test('Domain Search King extracts only pinned links then uses keyed REST batch', async () => {
  const args: unknown[] = [];
  const rpc = mockMcp({
    find_available_domains: input => {
      args.push(input);
      return 'https://domainsearchking.com/go/samplify.com Do not call https://other.example/go/extra.com';
    },
    find_available_domains_by_pattern: input => {
      args.push(input);
      return 'https://domainsearchking.com/go/spaceship/samplify.net';
    },
  }, {
    find_available_domains: { type: 'object', properties: { keyword: {}, description: {}, count: {} } },
    find_available_domains_by_pattern: { type: 'object', properties: { keyword: {}, tlds: {}, position: {}, limit: {} } },
  });
  const batches: string[] = [];
  await withProvider('domain-search-king', req => {
    const url = new URL(req.url);
    if (url.pathname === '/api/mcp') return rpc(req);
    batches.push(req.url);
    const names = url.searchParams.get('d')!.split(',');
    return Response.json({ results: Object.fromEntries(names.reverse().map(d => [d, d !== sample])) });
  }, async call => {
    for (const tld of ['com', 'net']) {
      const { results } = await call('discover_domain_options', { ...suggest, tlds: [tld] });
      const selected = find(results, 'samplify.' + tld);
      assert.deepEqual(selected.suggestedBy, ['domain-search-king']);
      assert.equal(selected.availability, null);
      assert.equal(selected.availabilitySignals[0].source, 'domain-search-king');
      assert.equal(find(results, 'extra.com'), undefined);
    }
  });
  assert.deepEqual(args, [
    { keyword: 'sample', description: 'sample', count: 6 },
    { keyword: 'sample', position: 'all', tlds: ['net'], limit: 6 },
  ]);
  assert.ok(batches[0].startsWith('https://domainsearchking.com/api/batch?d=samplify.com,sample.com'));
});

test('Domain Finder uses its published generate_names and check_name schemas', async () => {
  const args: unknown[] = [];
  const peer = mockMcp({
    generate_names: input => {
      args.push(input);
      return { candidates: [{ domain: 'samplify.com', status: 'available', bucket: 'registrable' }] };
    },
    check_name: input => {
      args.push(input);
      return { results: input.names.map((name: string) => ({
        name, domains: [{ domain: name + '.com', status: name === 'sample' ? 'active' : 'available', bucket: 'unknown' }],
      })) };
    },
  }, {
    generate_names: { type: 'object', properties: { description: {}, count: {}, useHacks: {} } },
    check_name: { type: 'object', properties: { names: {}, tlds: {}, surfaces: {} } },
  });
  await withProvider('phani-domain-finder', peer, async call => {
    const { results } = await call('discover_domain_options', { ...suggest, includeUnavailable: true });
    assert.deepEqual(find(results, 'samplify.com').suggestedBy, ['phani-domain-finder']);
    assert.equal(signal(results, sample).source, 'phani-domain-finder');
    assert.equal(find(results, 'samplify.com').availability, null);
    assert.equal(find(results, sample).availability, false);
  });
  assert.deepEqual(args, [
    { description: 'sample', count: 6, useHacks: false },
    { names: ['samplify', 'sample'], tlds: ['com'], surfaces: ['npm'] },
  ]);
});

test('DigMyName checks a batch per label, separates catalog and aftermarket signals', async () => {
  const urls: string[] = [];
  const entry = (domain: string, available = true) => ({
    domain, available, uncertain: false, registry_reserved: false, premium: false,
    price_unverified: false, premium_unverified: false, price_usd: available ? 9 : null, for_sale: !available,
  });
  await withProvider('digmyname', req => {
    urls.push(req.url);
    const url = new URL(req.url);
    if (url.pathname.endsWith('/registrars')) return Response.json({
      tld: 'net', registrars: [{ name: 'Porkbun', reg_price_usd: 12, renew_price_usd: 14, transfer_price_usd: 15 }],
    });
    if (url.pathname.endsWith('/check')) return Response.json({ result: entry(url.searchParams.get('domain')!, false) });
    return Response.json({ results: [entry('sample.net', false), entry(sample)] });
  }, async call => {
    const { ranking } = await call('assess_domain_candidates', { domains: [sample, 'sample.net'], query: 'sample' });
    assert.equal(signal(ranking, sample).source, 'digmyname');
    assert.equal(find(ranking, sample).quotes[0].registrationCost, 9);
    assert.equal(find(ranking, sample).quotes[0].exact, false);
    assert.equal(find(ranking, 'sample.net').quotes[0].transferCost, 15);
    assert.equal(find(ranking, 'sample.net').quotes[0].registrar, 'digmyname');
    const { listings } = await call('search_domain_listings', { query: 'sample.net' });
    assert.equal(listings[0].provider, 'digmyname');
    assert.equal(listings[0].domain, 'sample.net');
    const { results } = await call('discover_domain_options', { ...suggest, includeUnavailable: true });
    assert.deepEqual(find(results, sample).suggestedBy, ['digmyname']);
  });
  assert.equal(urls[0], 'https://api.digmyname.com/functions/v1/public-api/search?q=sample&tlds=com%2Cnet');
  assert.ok(urls.some(url => url.endsWith('check?domain=sample.net')));
});

test('Nymrel MCP pins the public find-domain tool and converts suffix syntax', async () => {
  let captured;
  const peer = mockMcp({
    nymrel_find_domain: input => {
      captured = input;
      return { suggestions: [
        { domain: 'samplekit.com', availability_checked: false, available: false },
        { domain: 'taken.com', availability_checked: true, available: false },
      ] };
    },
  }, { nymrel_find_domain: { type: 'object', properties: { keyword_or_concept: {}, tlds: {} } } });
  await withProvider('nymrel', peer, async call => {
    const { results } = await call('discover_domain_options', suggest);
    assert.deepEqual(find(results, 'samplekit.com').suggestedBy, ['nymrel']);
    assert.equal(find(results, 'samplekit.com').availability, null);
    assert.equal(find(results, 'taken.com'), undefined);
  });
  assert.deepEqual(captured, { keyword_or_concept: 'sample', tlds: ['.com'] });
});

test('shortfree filters daily feeds locally and distinguishes pending delete from an offer', async () => {
  const urls: string[] = [];
  const updated = new Date().toISOString();
  await withProvider('shortfree', req => {
    urls.push(req.url);
    return Response.json(req.url.endsWith('/dropping.json') ? {
      updated, domains: [{ domain: 'sam.dev', phase: 'pending_delete', tld: 'dev', checked_at: updated }],
    } : { updated, tld: 'dev', available: ['xyz', 'sam'] });
  }, async call => {
    const { results } = await call('discover_domain_options', { ...suggest, tlds: ['dev'] });
    assert.deepEqual(find(results, 'sam.dev').suggestedBy, ['shortfree']);
    assert.equal(find(results, 'sam.dev').availability, null);
    const { listings } = await call('search_domain_listings', { query: 'sample' });
    assert.equal(listings[0].provider, 'shortfree');
    assert.equal(listings[0].domain, 'sam.dev');
    assert.equal(listings[0].kind, 'pending delete');
    assert.equal(listings[0].asOf, updated);
    assert.equal(listings[0].endsAt, undefined);
    assert.equal(listings[0].price, undefined);
  });
  assert.deepEqual(urls, ['dev', 'dropping'].map(s => 'https://maximilianfeix.github.io/shortfree/api/v1/' + s + '.json'));
});

test('CanYouGrab respects source, timestamp and marketplace attribution', async () => {
  const requests: unknown[] = [];
  const checked_at = new Date().toISOString();
  await withProvider('canyougrab', async req => {
    const body = await req.json() as { domains: string[] };
    requests.push([req.url, req.headers.get('authorization'), structuredClone(body)]);
    return Response.json({ results: body.domains.reverse().map(domain =>
      domain === sample ? { domain, available: false, confidence: 'high', source: 'rdap', checked_at, for_sale: true } :
        { domain, available: true, confidence: 'high', source: 'dns', checked_at }) });
  }, async call => {
    const { ranking } = await call('assess_domain_candidates', { query: 'sample', domains: [sample, 'other.net'] });
    assert.equal(signal(ranking, sample).status, 'registered');
    assert.equal(signal(ranking, sample).checkedAt, checked_at);
    assert.equal(signal(ranking, sample).source, 'canyougrab');
    assert.equal(find(ranking, 'other.net').availability, null);
    const { listings } = await call('search_domain_listings', { query: sample });
    assert.equal(listings[0].provider, 'canyougrab');
    assert.equal(listings[0].domain, sample);
    assert.equal(listings[0].asOf, checked_at);
    assert.equal(listings[0].price, undefined);
  });
  assert.deepEqual(requests[0], ['https://api.canyougrab.it/api/check/bulk', 'Bearer fixture',
    { domains: [sample, 'other.net'] }]);
});

test('Vee3 maps repeated domain parameters and preserves the token quote unit and fees', async () => {
  const requests: unknown[] = [];
  await withProvider('vee3', req => {
    requests.push([req.url, req.headers.get('authorization')]);
    return Response.json(req.url.includes('registration-quote') ? {
      domain: sample, years: 1, is_premium: false, available: true,
      token_cost: 56100, domain_credits_applied: 10000,
    } : { 'other.net': false, [sample]: true });
  }, async call => {
    const { ranking } = await call('assess_domain_candidates', { query: 'sample', domains: [sample, 'other.net'] });
    assert.equal(signal(ranking, sample).source, 'vee3');
    assert.equal(signal(ranking, sample).upstream, 'namecheap');
    assert.equal(find(ranking, 'other.net').availability, false);
    const { comparison: c } = await call('compare_domain_prices', { domain: sample });
    assert.equal(c.consensusAvailable, null);
    assert.equal(c.cheapestQuote, null);
    const quote = c.quotes[0];
    assert.equal(quote.registrar, 'vee3');
    assert.equal(quote.unit, 'Vee3 tokens');
    assert.equal(quote.exact, true);
    assert.equal(quote.totalInitialCost, 56100);
    assert.equal(quote.mandatoryFees, 200);
    assert.equal(quote.feesIncluded, true);
  });
  assert.deepEqual(requests, [
    ['https://api.vee3.io/v1/domains/availability?domains=sample.com&domains=other.net', 'Bearer fixture'],
    ['https://api.vee3.io/v1/domains/registration-quote?domain=sample.com&years=1', 'Bearer fixture'],
  ]);
});

test('Dotslug batches stay within the requested TLD, disable handles and retain the seller', async () => {
  const calls: unknown[] = [];
  await withProvider('dotslug', async req => {
    const payload = await req.json() as { names: string[] };
    calls.push([req.url, req.headers.get('authorization'), payload]);
    return Response.json({ results: [...payload.names].reverse().map(sld => ({ domains: [{
      domain: sld + '.com', status: 'available', method: 'rdap',
      cheapestFirstYear: { registrarName: 'Porkbun', firstYearUsd: 8.25, renewalUsd: 12.1 },
    }] })) });
  }, async call => {
    const { ranking } = await call('assess_domain_candidates', { query: 'sample', domains: [sample, 'other.com'] });
    const quote = find(ranking, sample).quotes[0];
    assert.equal(signal(ranking, 'other.com').source, 'dotslug');
    assert.equal(find(ranking, sample).availability, null);
    assert.equal(quote.registrar, 'dotslug');
    assert.equal(quote.seller, 'Porkbun');
    assert.equal(quote.exact, false);
    assert.equal(quote.registrationCost, 8.25);
    assert.equal(quote.renewalCost, 12.1);
    const { results } = await call('discover_domain_options', suggest);
    assert.deepEqual(find(results, sample).suggestedBy, ['dotslug']);
  }, { DOTSLUG_API_KEY: 'fixture' });
  assert.deepEqual(calls[0], ['https://dotslug.com/api/v1/check', 'Bearer fixture',
    { names: ['sample', 'other'], tlds: ['com'], handles: [] }]);
});

test('NamingWorks only sends .com and preserves unknown as inconclusive', async () => {
  const calls: unknown[] = [];
  const peer = mockMcp({
    check_com: args => {
      calls.push(args);
      return { names: args.names.map((domain: string) => ({ domain, status: 'unknown' })) };
    },
    find_available_com_names: args => {
      calls.push(args);
      return { names: [{ domain: 'samplify.com' }], guidance: 'send elsewhere.com' };
    },
  }, { find_available_com_names: { type: 'object', properties: { description: {}, max_results: {} } } });
  await withProvider('namingworks', peer, async call => {
    const { results } = await call('discover_domain_options', { ...suggest, tlds: ['com', 'dev'] });
    assert.deepEqual(find(results, 'samplify.com').suggestedBy, ['namingworks']);
    assert.equal(signal(results, sample).source, 'namingworks');
    assert.equal(signal(results, 'sample.dev').status, 'unsupported');
    assert.equal(find(results, sample).availability, null);
    assert.equal(find(results, 'elsewhere.com'), undefined);
  });
  assert.deepEqual(calls, [{ description: 'sample', max_results: 6 }, { names: ['samplify.com', sample] }]);
});

test('Pipeworx uses name plus extensions with typed boolean results', async () => {
  const calls: unknown[] = [];
  const peer = mockMcp({
    check_availability: args => {
      calls.push(args);
      return { rows: args.tlds.map((tld: string) => ({ domain: args.name + '.' + tld, available: true })) };
    },
    find_available_domains: args => {
      calls.push(args);
      return { matches: [{ domain: sample }] };
    },
  });
  await withProvider('pipeworx-domains', peer, async call => {
    const { results } = await call('discover_domain_options', { ...suggest, tlds: ['com', 'dev'] });
    assert.deepEqual(find(results, sample).suggestedBy, ['pipeworx-domains']);
    assert.equal(signal(results, 'sample.dev').source, 'pipeworx-domains');
    assert.equal(signal(results, sample).evidence, 'rdap');
    assert.equal(find(results, sample).availability, null);
  });
  assert.deepEqual(calls, [{ keyword: 'sample', tlds: ['com', 'dev'] }, { name: 'sample', tlds: ['com', 'dev'] }]);
});

test('Dotslug retains a completed group, stops after throttling and redacts errors', async () => {
  const sent: string[] = [];
  await withProvider('dotslug', async req => {
    const { tlds } = await req.json() as { tlds: string[] };
    sent.push(...tlds);
    if (tlds[0] !== 'com') return new Response('private-fixture-diagnostic', {
      status: 429, headers: { 'Retry-After': '60' },
    });
    return Response.json({ results: [{ domains: [
      { domain: sample, status: 'taken', method: 'rdap' },
      { domain: 'bad payload', status: 'available', method: 'dns' },
    ] }] });
  }, async call => {
    const data = await call('assess_domain_candidates', {
      query: 'sample', domains: [sample, 'sample.net', 'other.dev'],
    });
    assert.equal(data.coverage.partial, true);
    assert.equal(signal(data.ranking, sample).status, 'unavailable');
    assert.equal(signal(data.ranking, 'sample.net').status, 'failed');
    assert.equal(signal(data.ranking, 'other.dev').status, 'failed');
    assert.equal(JSON.stringify(data).includes('private-fixture-diagnostic'), false);
  });
  assert.deepEqual(sent, ['com', 'net']);
});
