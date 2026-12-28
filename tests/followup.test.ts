// Synthetic examples adapted from the documentation cited by docs/providers/followup.json.
// INI framing and field indices follow unmodified API Reference 3.0 §§1.3 and 2.3.2.2.
// No customer data or live calls.
import assert from 'node:assert/strict';
import test from 'node:test';
import { withProvider } from './helpers.js';

const domain = 'sample.com';
const compare = 'compare_domain_prices';
const assess = 'assess_domain_candidates';
const resale = 'search_domain_listings';
const query = 'sample';

test('SupportHost preserves the minimum-term net total and distinguishes a cached positive from fresh evidence', async () => {
  const sent: Request[] = [];
  await withProvider('supporthost', req => {
    sent.push(req);
    return Response.json({ data: {
      name: 'SAMPLE.AI.', available: true, currency: 'GBP', register_price: 125, transfer_price: 95, min_years: 2,
    } });
  }, async call => {
    const { comparison: c } = await call(compare, { domain: 'sample.ai' });
    assert.equal(c.availabilitySignals[0].source, 'supporthost');
    assert.equal(c.availabilitySignals[0].status, 'available');
    assert.equal(c.consensusAvailable, null);
    const [q] = c.quotes;
    assert.deepEqual([q.registrar, q.exact, q.currency, q.totalInitialCost, q.minimumRegistrationYears,
      q.registrationCost, q.transferCost], ['supporthost', true, 'GBP', 125, 2, undefined, 95]);
  });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].url, 'https://portal.supporthost.com/api/v1/reseller/domains/check?name=sample.ai');
  assert.equal(sent[0].method, 'GET');
  assert.equal(sent[0].headers.get('Authorization'), 'Bearer fixture');
});

test('SupportHost account catalog remains an estimate on null availability', async () => {
  const paths: string[] = [];
  await withProvider('supporthost', req => {
    paths.push(new URL(req.url).pathname);
    if (req.url.endsWith('/pricing')) return Response.json({
      data: { currency: 'EUR', tlds: [{ extension: '.com', min_years: 1,
        register: [{ years: 3, price: 42 }, { years: 1, price: 13 }],
        renew: [{ years: 1, price: 14 }], transfer: [{ years: 1, price: 12 }] }] },
    });
    return Response.json({ data: { name: domain, min_years: 1, currency: 'EUR', available: null, register_price: null } });
  }, async call => {
    const { comparison: c } = await call(compare, { domain });
    assert.equal(c.consensusAvailable, null);
    const [q] = c.quotes;
    assert.deepEqual([q.registrar, q.exact, q.currency, q.registrationCost, q.renewalCost, q.transferCost],
      ['supporthost', false, 'EUR', 13, 14, 12]);
    assert.equal(c.cheapestQuote, null);
  });
  assert.equal(paths[1], '/api/v1/reseller/pricing');
});

test('reseller.co.tz accepts only bookable registry responses with sellable premiums and whole TZS', async () => {
  const sent: Request[] = [];
  await withProvider('reseller-tz', async req => {
    sent.push(req);
    const { domain_name } = await req.clone().json();
    const reserved = domain_name === 'held.co.tz';
    const premium = !reserved;
    return Response.json({ success: true, data: {
      domain_name, status: reserved ? 'reserved' : 'premium', reserved, premium,
      available: !reserved, bookable: !reserved && domain_name !== 'ambiguous.co.tz',
      premium_sellable: domain_name !== 'restricted.co.tz', price: { registration: 45000, renewal: 20000, transfer: 0 },
    } });
  }, async call => {
    const { ranking } = await call(assess, { query, domains: ['sample.co.tz', 'restricted.co.tz', 'held.co.tz', 'ambiguous.co.tz'] });
    const find = (domain: string) => ranking.find((r: any) => r.domain === domain);
    const { cheapestQuote: q, availabilitySignals: [s] } = find('sample.co.tz');
    assert.deepEqual([s.source, s.evidence, s.available, s.status], ['reseller-tz', 'registry', true, 'premium']);
    assert.deepEqual([q.registrar, q.currency, q.totalInitialCost, q.renewalCost, q.transferCost],
      ['reseller-tz', 'TZS', 45000, 20000, 0]);
    assert.equal(find('restricted.co.tz').status, 'restricted');
    assert.equal(find('held.co.tz').status, 'reserved');
    assert.equal(find('ambiguous.co.tz').status, 'failed');
  });
  assert.equal(sent.length, 4);
  assert.ok(sent.every(req => req.method === 'POST' && req.url === 'https://reseller.co.tz/api/v1/domains/check' &&
    req.headers.get('x-api-key') === 'fixture'));
  assert.deepEqual(await sent[0].json(), { domain_name: 'sample.co.tz' });
});

test('united-domains CheckDomains matches reordered indices, premium net amount and individual aftermarket listing', async () => {
  const sent: Request[] = [];
  const response = [
    '[RESPONSE]', 'code = 200', 'property[DOMAIN][0] = SECOND.COM.', 'property[domaincheck][0] = 211 Unavailable',
    'property[RESERVED][0] = 1', 'property[domain][1] = sample.com', 'property[domain check][1] = 210 Available',
    'property[PREMIUM][1] = 1', 'property[PRICE][1] = 201.92', 'property[CURRENCY][1] = EUR',
    'property[PREAP][1] = 10.00', 'property[PREAPCURRENCY][1] = EUR', 'EOF',
  ].join('\r\n');
  await withProvider('ud-reselling', req => {
    sent.push(req);
    if (sent.length === 1) return new Response(response);
    return new Response(['[RESPONSE]', 'code = 200', 'property[domain][0] = sample.com',
      'property[domaincheck][0] = 211 Taken', 'property[aftermarket][0] = 1', 'property[buythrough][0] = sedo',
      'property[aftermarketprice][0] = 1200', 'property[aftermarketcurrency][0] = CHF', 'EOF'].join('\n'));
  }, async call => {
    const { ranking, coverage } = await call(assess, { query, domains: [domain, 'second.com', 'omitted.com'] });
    assert.ok(coverage.partial);
    const find = (domain: string) => ranking.find((r: any) => r.domain === domain);
    assert.equal(find(domain).availabilitySignals[0].source, 'ud-reselling');
    assert.equal(find(domain).status, 'premium');
    const [q] = find(domain).quotes;
    assert.deepEqual([q.registrar, q.reportedAmount, q.currency, q.mandatoryFees, q.exact, q.registrationCost],
      ['ud-reselling', 201.92, 'EUR', 10, true, undefined]);
    assert.equal(find('second.com').status, 'reserved');
    assert.equal(find('omitted.com').status, 'failed');
    const { listings: [listing] } = await call(resale, { query: domain });
    assert.deepEqual([listing.provider, listing.upstream, listing.domain, listing.currency, listing.price],
      ['ud-reselling', 'sedo', domain, 'CHF', 1200]);
  });
  assert.ok(sent.every(req => req.method === 'POST' && req.url === 'https://api.domainreselling.de/api/call.cgi'));
  assert.deepEqual(Object.fromEntries(new URLSearchParams(await sent[0].text())), {
    command: 'CheckDomains', s_login: 'fixture', s_pw: 'fixture', domain0: domain, domain1: 'second.com', domain2: 'omitted.com',
  });
});

test('united-domains refuses truncated INI and does not expose arbitrary diagnostics', async () => {
  await withProvider('ud-reselling', () => new Response(
    '[RESPONSE]\ncode=200\nproperty[domain][0]=sample.com\nproperty[domaincheck][0]=210 private-diagnostic'
  ), async call => {
    const output = await call(compare, { domain });
    assert.equal(output.comparison.status, 'failed');
    assert.doesNotMatch(JSON.stringify(output), /private-diagnostic|fixture/);
  });
});

function epp(name: string, registered: boolean) {
  return Response.json({ status: 'success', domain: name,
    timestamp: new Date().toISOString().replace('Z', '+00:00Z'), result: {
      availability: { registered, reserved: false }, market: { premium: false, aftermarket: registered, priced: registered },
      lifecycle: { in_redemption_period: false, pending_delete: false },
    } });
}

test('Domai accepts name data from a stream and verifies EPP records without inferring eligibility from non-registration', async () => {
  const sent: Request[] = [];
  await withProvider('domai', req => {
    sent.push(req);
    if (req.url.includes('/suggest/')) return new Response('data: samplelabs.com samplelabs.net\n\ndata: bad.example\n',
      { headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } });
    const name = new URL(req.url).searchParams.get('domain')!;
    return epp(name, name === 'samplelabs.com');
  }, async call => {
    const { results } = await call('discover_domain_options', { query, tlds: ['com'], maxResults: 3, maxBaseNames: 1,
      includeUnavailable: true });
    assert.deepEqual(results.find((r: any) => r.domain === 'samplelabs.com').suggestedBy, ['domai']);
    assert.equal(results.find((r: any) => r.domain === 'samplelabs.com').availability, false);
    assert.equal(results.find((r: any) => r.domain === domain).availability, null);
    const { listings: [row] } = await call(resale, { query: 'samplelabs.com' });
    assert.deepEqual([row.provider, row.domain, row.price], ['domai', 'samplelabs.com', undefined]);
  });
  assert.equal(sent.length, 4);
  assert.ok(sent.every(req => req.method === 'GET' && req.headers.get('Authorization') === 'Token fixture'));
  assert.equal(new URL(sent[0].url).searchParams.get('TLDpreference'), '[".com"]');
  assert.ok(sent.slice(1).every(req => new URL(req.url).pathname === '/domains/EPPAvail/'));
});

for (const [mode, path] of [['variations', '/intelligence/nameVariations/'], ['alternatives', '/intelligence/closeAlternatives'],
  ['registrations', '/intelligence/keywordRegistrations']]) {
  test('Domai operator-selected ' + mode + ' returns candidate names only', async () => {
    const paths: string[] = [];
    await withProvider('domai', req => {
      const url = new URL(req.url);
      paths.push(url.pathname);
      if (url.pathname.includes('/EPPAvail/')) return epp(url.searchParams.get('domain')!, false);
      const names = [{ domain: 'suggested.com', available: true }];
      return Response.json({ status: 'success', ...(mode === 'variations' ? { domains: names } :
        { results: mode === 'registrations' ? { domains: names } : names }) });
    }, async call => {
      const { results } = await call('discover_domain_options',
        { query: domain, tlds: ['com'], maxResults: 3, maxBaseNames: 1 });
      const item = results.find((r: any) => r.domain === 'suggested.com');
      assert.deepEqual(item.suggestedBy, ['domai']);
      assert.equal(item.availability, null);
    }, { DOMAI_SUGGESTION_MODE: mode });
    assert.equal(paths[0], path);
  });
}

test('Domai Basic canonicalizes incomplete bulk index evidence and does not assign availability', async () => {
  const sent: Request[] = [];
  await withProvider('domai-basic', req => {
    sent.push(req);
    return Response.json({ status: 'success', results: [
      { domain: 'OTHER.COM.', available: false }, { domain: 'sample.com', available: true },
    ] });
  }, async call => {
    const { ranking } = await call(assess, { query, domains: [domain, 'other.com', 'omitted.com'] });
    assert.ok(ranking.every((r: any) => r.availability === null));
    assert.equal(ranking.find((r: any) => r.domain === domain).availabilitySignals[0].source, 'domai-basic');
    assert.equal(ranking.find((r: any) => r.domain === 'omitted.com').status, 'failed');
  });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].headers.get('Authorization'), 'Token fixture');
  assert.equal(new URL(sent[0].url).pathname, '/domains/basicBulkAvail/');
  assert.deepEqual(JSON.parse(new URL(sent[0].url).searchParams.get('domains')!), [domain, 'other.com', 'omitted.com']);
});
