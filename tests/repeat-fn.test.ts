import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { withProvider } from './helpers.js';

// Synthetic fixtures based on the per-provider references linked in
// docs/providers/repeat-fn.json. All reads pass through the public tools.
const domains = ['first.com', 'second.com', 'omitted.com'];
const inputs = { query: 'sample', domains };
const byName = (rows: any[], name: string) => rows.find(row => row.domain === name);

test('Fabulous XML v1.2 validates the command, echoed name and response status without leaking parameters', async () => {
  const calls: unknown[] = [];
  await withProvider('fabulous', req => {
    const url = new URL(req.url);
    const domain = url.searchParams.get('domain');
    calls.push([req.method, url.origin + url.pathname, domain,
      url.searchParams.get('username') === process.env.FABULOUS_USERNAME,
      url.searchParams.get('password') === process.env.FABULOUS_PASSWORD]);
    return new Response('<!DOCTYPE fabulous SYSTEM "https://api.fabulous.com/schema/fab.dtd">' +
      '<fabulous><request><action>checkDomain</action><params>' +
      '<param name="domain">' + (domain === domains[2] ? 'other.com' : domain) + '</param>' +
      '<param name="password">private-echo</param></params></request><response>' +
      '<status>' + (domain === domains[1] ? '501' : '200') + '</status></response></fabulous>');
  }, async call => {
    for (const [i, domain] of domains.entries()) {
      const { comparison } = await call('compare_domain_prices', { domain });
      const signal = comparison.availabilitySignals[0];
      assert.equal(signal.source, 'fabulous');
      assert.equal(signal.status, ['available', 'unavailable', 'failed'][i]);
      assert.equal(signal.available, i === 1 ? false : null);
      assert.doesNotMatch(JSON.stringify(comparison), /private-echo/);
    }
    await call('assess_domain_candidates', inputs);
  });
  assert.deepEqual(calls, domains.map(name => ['GET', 'https://api.fabulous.com/checkDomain', name, true, true]));
});

test('Kouming signed requests are single use and preserve a quote of unknown currency and term', async () => {
  const calls: unknown[] = [];
  const timestamps = new Set<string>();
  await withProvider('kouming', async req => {
    const body = new URLSearchParams(await req.text());
    const time = body.get('time')!;
    timestamps.add(time);
    const parts = [time, body.get('random')!, process.env.KOUMING_KEY!];
    const expected = createHash('md5').update(parts.sort().join('')).digest('hex').toUpperCase();
    calls.push([req.url, req.method, body.get('domainName'), body.get('signature') === expected,
      body.get('user') === process.env.KOUMING_USER, !body.has('key')]);
    return Response.json(req.url.endsWith('/search') ? { code: 0 } :
      { code: 0, data: { create: '7.80', renewal: '9.00', transferIn: '0.00' } });
  }, async call => {
    const { comparison } = await call('compare_domain_prices', { domain: domains[0] });
    const signal = comparison.availabilitySignals[0];
    assert.deepEqual([signal.source, signal.status, signal.available], ['kouming', 'available', null]);
    const q = comparison.quotes[0];
    assert.deepEqual([q.registrar, q.exact, q.reportedAmount, q.renewalCost, q.transferCost, q.currency, q.registrationCost],
      ['kouming', true, 7.8, 9, undefined, 'UNKNOWN', undefined]);
    assert.equal(comparison.cheapestQuote, null);
  });
  assert.equal(timestamps.size, 2);
  assert.deepEqual(calls, ['search', 'price'].map(op => [
    'https://api.kouming.com/domainBasis/' + op, 'POST', domains[0], true, true, true,
  ]));
});

test('NameCrane requires accurate registry checks and separates exact prices from annual estimates', async () => {
  const calls: unknown[] = [];
  await withProvider('namecrane', async req => {
    calls.push([req.method, req.url, req.headers.get('Authorization') === 'Bearer ' + process.env.NAMECRANE_TOKEN,
      req.method === 'POST' ? await req.json() : null]);
    if (req.url.endsWith('/pricing')) return Response.json([{ tld: 'com', register_price: 9, transfer_price: null }]);
    return Response.json([
      { domain: domains[1], available: false, premium: false },
      { domain: 'FIRST.COM.', available: true, premium: true, price: 125, renewal_price: 18, min_years: 2 },
    ]);
  }, async call => {
    const { ranking, coverage } = await call('assess_domain_candidates', inputs);
    const first = byName(ranking, domains[0]);
    assert.equal(first.availability, true);
    const sig = first.availabilitySignals[0];
    assert.deepEqual([sig.source, sig.status, sig.evidence], ['namecrane', 'premium', 'registry']);
    const q = first.quotes[0];
    assert.deepEqual([q.exact, q.registrar, q.currency, q.registrationCost, q.minimumRegistrationYears, q.totalInitialCost],
      [true, 'namecrane', 'UNKNOWN', 125, 2, undefined]);
    const second = byName(ranking, domains[1]);
    assert.equal(second.availability, false);
    assert.deepEqual(second.quotes.map((p: any) => [p.registrar, p.exact, p.registrationCost, p.transferCost]),
      [['namecrane', false, 9, undefined]]);
    assert.equal(byName(ranking, domains[2]).availabilitySignals[0].status, 'failed');
    assert.equal(coverage.partial, true);
  });
  assert.deepEqual(calls, [
    ['POST', 'https://namecrane.com/api/v1/domains/check', true, { domains, accurate: true }],
    ['GET', 'https://namecrane.com/api/v1/domains/pricing', true, null],
  ]);
});

test('NordName v3 checks multiple names with premium net prices and TLD tariffs in EUR', async () => {
  const calls: unknown[] = [];
  await withProvider('nordname', req => {
    const url = new URL(req.url);
    calls.push([req.method, url.origin + url.pathname, url.searchParams.get('domain'), url.searchParams.get('check_price'),
      req.headers.get('Authorization') === 'token ' + process.env.NORDNAME_KEY]);
    if (url.pathname.endsWith('/tld/com')) return Response.json({ tld: 'com', technical: { registration_years: [3, 2] },
      prices: { registration: { price: 12, standard_price: 14 }, renewal: { price: 16 } } });
    return Response.json([
      { domain: domains[1], avail: false, is_premium: false },
      { domain: domains[2], avail: 'true', is_premium: false },
      { domain: domains[0], avail: true, is_premium: true,
        prices: { register: { price: { net_price: '175.50' } }, renew: { price: { net_price: 30 } } } },
    ]);
  }, async call => {
    const { ranking } = await call('assess_domain_candidates', inputs);
    const first = byName(ranking, domains[0]);
    assert.equal(first.availability, null);
    assert.equal(first.availabilitySignals[0].source, 'nordname');
    assert.equal(first.availabilitySignals[0].status, 'premium');
    const q = first.quotes[0];
    assert.deepEqual([q.registrar, q.exact, q.currency, q.reportedAmount, q.renewalCost], ['nordname', true, 'EUR', 175.5, 30]);
    const estimate = byName(ranking, domains[1]).quotes[0];
    assert.deepEqual([estimate.registrar, estimate.exact, estimate.registrationCost, estimate.minimumRegistrationYears],
      ['nordname', false, 12, 2]);
    assert.equal(byName(ranking, domains[2]).availabilitySignals[0].status, 'failed');
  });
  assert.deepEqual(calls, [
    ['GET', 'https://api.nordname.fi/api/v3/domain/availability', domains.join(','), 'true', true],
    ['GET', 'https://api.nordname.fi/api/v3/tld/com', null, null, true],
  ]);
});

const line = { type: 'result', available: true, status: 'AVAILABLE', cached: false, simulated: false };
const price = { amount: '12.80', icannFee: '0.20', total: '13.00', currency: 'AED' };
const ndjson = (...rows: object[]) => new Response(rows.map(row => JSON.stringify(row)).join('\n') + '\n');

test('Gatehills validates streamed results, distinguishes cached or simulated checks and preserves ICANN fees', async () => {
  const calls: unknown[] = [];
  await withProvider('gatehills', req => {
    const url = new URL(req.url);
    calls.push([req.method, url.origin + url.pathname, url.searchParams.get('domains') ?? url.searchParams.get('tlds'),
      req.headers.get('Authorization') === 'Bearer ' + process.env.GATEHILLS_KEY]);
    if (url.pathname.endsWith('/pricing')) return Response.json({
      currency: 'AED', tlds: [{ tld: 'com', register: price, renew: { ...price, currency: 'USD' } }],
    });
    return ndjson({ ...line, domain: domains[2], simulated: true },
      { ...line, domain: 'taken.com', available: false, status: 'TAKEN', transferPrice: price },
      { ...line, domain: domains[1], cached: true },
      { ...line, domain: domains[0], status: 'PREMIUM', premiumPrice: price }, { type: 'summary' });
  }, async call => {
    const { ranking } = await call('assess_domain_candidates', { ...inputs, domains: [...domains, 'taken.com'] });
    const first = byName(ranking, domains[0]);
    assert.equal(first.availability, true);
    const sig = first.availabilitySignals[0];
    assert.deepEqual([sig.source, sig.status, sig.evidence], ['gatehills', 'premium', 'registry']);
    const q = first.quotes[0];
    assert.deepEqual([q.registrar, q.exact, q.registrationCost, q.mandatoryFees, q.feesIncluded, q.currency],
      ['gatehills', true, 13, 0.2, true, 'AED']);
    const cached = byName(ranking, domains[1]);
    assert.equal(cached.availability, null);
    const est = cached.quotes[0];
    assert.deepEqual([est.registrar, est.exact, est.registrationCost, est.renewalCost], ['gatehills', false, 13, undefined]);
    const transfer = byName(ranking, 'taken.com').quotes[0];
    assert.deepEqual([transfer.transferCost, transfer.registrationCost], [13, undefined]);
    assert.equal(byName(ranking, domains[2]).availabilitySignals[0].status, 'failed');
  });
  assert.deepEqual(calls, [
    ['GET', 'https://www.gatehills.com/api/v1/domains/search/stream', [...domains, 'taken.com'].join(','), true],
    ['GET', 'https://www.gatehills.com/api/v1/pricing', 'com', true],
  ]);
});

test('Gatehills suggestions are verified separately and interrupted streams report partial coverage', async () => {
  const searches: string[] = [];
  await withProvider('gatehills', req => {
    const params = new URL(req.url).searchParams;
    if (params.has('q')) {
      searches.push(params.toString());
      return ndjson({ type: 'suggestion', domain: 'suggested.com' }, { type: 'summary' });
    }
    return ndjson(...params.get('domains')!.split(',').map(domain => ({
      ...line, domain, registerPrice: price, transferPrice: price, available: domain === 'suggested.com',
      status: domain === 'suggested.com' ? 'AVAILABLE' : 'TAKEN',
    })));
  }, async call => {
    const { results, coverage } = await call('discover_domain_options', { query: 'sun flower', tlds: ['com'], maxResults: 1 });
    assert.equal(results[0].domain, 'suggested.com');
    assert.deepEqual(results[0].suggestedBy, ['gatehills']);
    assert.equal(results[0].availability, true);
    assert.ok(coverage.issues.some((i: any) => i.reason === 'Gatehills stream interrupted'));
  });
  assert.deepEqual(searches, ['q=sunflower&tlds=com&suggestions=true']);
});
