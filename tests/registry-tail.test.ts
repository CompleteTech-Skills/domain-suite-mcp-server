import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AvailabilitySignal, PriceQuote } from '../src/types.js';
import { withProvider } from './helpers.js';

// Synthetic examples derived from the first-party OpenAPI schemas referenced in
// docs/providers/registry-tail.json. No provider requests or recorded responses.
const namefiRow = {
  domain: 'sample.com', availability: true, importable: false, supported: true, isPremium: false,
  durationValidationInYears: { min: 1, max: 10 },
  pricingDetails: {
    registrationPrice: { type: 'PER_YEAR', price: { amount: 10.88, currency: 'USD' } },
    renewalPrice: { type: 'PER_YEAR', price: { amount: 12, currency: 'USD' } },
  },
};

test('Namefi single check preserves registrar evidence and sends no credentials', async () => {
  const requests: Request[] = [];
  await withProvider('namefi', req => {
    requests.push(req);
    return Response.json(namefiRow);
  }, async call => {
    const { comparison } = await call('compare_domain_prices', { domain: 'SAMPLE.com.' });
    const signal: AvailabilitySignal = comparison.availabilitySignals[0];
    const quote: PriceQuote = comparison.quotes[0];
    assert.deepEqual([signal.source, signal.status, signal.evidence], ['namefi', 'available', 'registrar']);
    assert.equal(comparison.consensusAvailable, null);
    assert.deepEqual([quote.registrar, quote.exact, quote.currency, quote.registrationCost, quote.totalInitialCost,
      quote.renewalCost], ['namefi', true, 'USD', 10.88, 10.88, 12]);
  });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, 'https://api.namefi.io/v-next/search/availability?domain=sample.com');
  assert.equal(requests[0].headers.has('x-api-key'), false);
});

test('Namefi matches reordered names, preserves term prices and flags missing rows', async () => {
  const domains = ['sample.ai', 'sample.app', 'sample.com', 'omitted.net'];
  const requests: Request[] = [];
  await withProvider('namefi', req => {
    requests.push(req);
    return Response.json([
      { ...namefiRow, availability: false, currentOwner: 'private owner' },
      { ...namefiRow, domain: 'SAMPLE.AI.', isPremium: true, durationValidationInYears: { min: 2, max: 10 },
        pricingDetails: {
          registrationPrice: { type: 'MULTI_YEAR', price: { 2: { currency: 'USD', amount: 160 } } },
          renewalPrice: { type: 'MULTI_YEAR', price: { 2: { currency: 'USD', amount: 165 } } },
        } },
      { ...namefiRow, domain: 'sample.app', supported: false },
      { ...namefiRow, domain: 'bad-data.com' },
    ]);
  }, async call => {
    const { ranking } = await call('assess_domain_candidates', { domains, query: 'sample' });
    type Entry = { domain: string; availabilitySignals: AvailabilitySignal[]; quotes: PriceQuote[] };
    const rows = new Map<string, Entry>(ranking.map((row: Entry) => [row.domain, row]));
    assert.equal(rows.size, 4);
    assert.deepEqual(domains.map(name => rows.get(name)!.availabilitySignals[0].status),
      ['premium', 'unsupported', 'unavailable', 'failed']);
    const quote = rows.get('sample.ai')!.quotes[0];
    assert.deepEqual([quote.registrar, quote.totalInitialCost, quote.registrationCost, quote.renewalTermCost,
      quote.renewalCost, quote.minimumRegistrationYears], ['namefi', 160, undefined, 165, undefined, 2]);
    assert.ok(!JSON.stringify(ranking).includes('private owner'));
  });
  assert.equal(requests.length, 1);
  const url = new URL(requests[0].url);
  assert.equal(url.pathname, '/v-next/search/bulk-availability');
  assert.deepEqual(url.searchParams.getAll('domains[]'), domains);
});

test('Namefi suggestions use the selected suffix, respect opt-in and carry no availability guarantee', async () => {
  const requests: Request[] = [];
  await withProvider('namefi-search', req => {
    requests.push(req);
    return Response.json({ domains: ['sample.com', 'sample.net'], page: 1, nextPage: null, pageSize: 5, totalPages: 1 });
  }, async call => {
    const query = { query: 'sample', tlds: ['com'], maxResults: 5 };
    await call('discover_domain_options', { ...query, shareBrief: false });
    assert.equal(requests.length, 0);
    const { results } = await call('discover_domain_options', query);
    const row = results.find((item: { domain: string }) => item.domain === 'sample.com');
    assert.deepEqual(row.suggestedBy, ['namefi-search']);
    assert.equal(row.availability, null);
    assert.ok(!results.some((item: { domain: string }) => item.domain === 'sample.net'));
  });
  assert.equal(requests.length, 1);
  const url = new URL(requests[0].url);
  assert.equal(url.pathname, '/v-next/search/suggestions');
  assert.equal(url.searchParams.get('query'), 'sample');
  assert.equal(url.searchParams.get('pageSize'), '5');
  assert.deepEqual(url.searchParams.getAll('selectedTlds[]'), ['com']);
  assert.equal(requests[0].headers.get('x-api-key'), 'fixture');
});

test('Namefi SSE accepts only explicit marketplace events and discards links, prices and generated ideas', async () => {
  const requests: Request[] = [];
  const event = { type: 'data-feed', data: { name: 'sample', source: 'feed', domains: [
    { domain: 'sample.net', displayDomain: 'sample.net', status: 'for-sale' },
    { domain: 'sample.com', displayDomain: 'sample.com', status: 'for-sale', url: 'https://ignored.invalid/' },
    { domain: 'idea.com', displayDomain: 'idea.com', status: 'no-dns' },
    { domain: 'bad domain', displayDomain: 'bad domain', status: 'for-sale' },
  ] } };
  await withProvider('namefi-search', req => {
    requests.push(req);
    return new Response('event: message\r\ndata: ' + JSON.stringify(event) +
      '\r\n\r\nevent: done\r\n\r\n', { headers: { 'content-type': 'text/event-stream; charset=utf-8' } });
  }, async call => {
    const { listings } = await call('search_domain_listings', { query: 'sample', tlds: ['com'], limit: 1 });
    assert.equal(listings.length, 1);
    const { provider, upstream, domain, kind, url, price } = listings[0];
    assert.deepEqual([provider, upstream, domain, kind, url, price],
      ['namefi-search', 'namefi', 'sample.com', 'for sale', undefined, undefined]);
  });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, 'https://api.namefi.io/v-next/search/ai');
  assert.equal(requests[0].method, 'POST');
  assert.equal(requests[0].headers.get('x-api-key'), 'fixture');
  assert.deepEqual(await requests[0].json(), { query: 'sample', selectedTlds: ['com'] });
});

test('DomainSense exact RDAP evidence retains the upstream timestamp and never confirms a missing record', async () => {
  const requests: Request[] = [];
  const fetchedAt = new Date().toISOString();
  await withProvider('domainsense', req => {
    requests.push(req);
    const found = requests.length === 1;
    return Response.json({ domain: 'sample.com', schemaVersion: 5, found, fetchedAt,
      rdapState: found ? 'found' : 'not_found', totalSignals: 5, observedSignals: 1 });
  }, async call => {
    const args = { domain: 'sample.com' };
    const { comparison } = await call('compare_domain_prices', args);
    const signal: AvailabilitySignal = comparison.availabilitySignals[0];
    assert.deepEqual([signal.source, signal.upstream, signal.status, signal.checkedAt],
      ['domainsense', 'iana-rdap', 'registered', fetchedAt]);
    assert.equal((await call('compare_domain_prices', args)).comparison.consensusAvailable, null);
  });
  assert.equal(requests[0].url, 'https://domainsense.org/api/domain/sample.com');
});

test('DNS Super does not turn a confirmed registry_not_found response into registrability', async () => {
  const requests: Request[] = [];
  await withProvider('dnssuper', req => {
    requests.push(req);
    const registered = requests.length === 2;
    return Response.json({ tool: 'domain-availability', target: 'sample.com', status: 'ok',
      fetched_at: new Date().toISOString(), cached: false, data: {
        name: 'sample.com', source: 'rdap', tier: 'A', certainty: 'confirmed', verdict: registered ? 'taken' : 'available',
        reason: registered ? 'registered_without_dns' : 'registry_not_found',
      } });
  }, async call => {
    const args = { domain: 'sample.com' };
    const { comparison } = await call('compare_domain_prices', args);
    const signal: AvailabilitySignal = comparison.availabilitySignals[0];
    assert.deepEqual([signal.source, signal.upstream, signal.evidence, signal.available],
      ['dnssuper', 'iana-rdap', 'rdap', null]);
    assert.equal((await call('compare_domain_prices', args)).comparison.status, 'registered');
  });
  assert.equal(requests.length, 2);
  assert.equal(requests[0].url, 'https://api.dnssuper.com/v1/availability?domain=sample.com&fresh=true');
  assert.equal(requests[0].headers.get('Authorization'), 'Bearer fixture');
});

test('DNS Super rejects mismatched targets and suppresses metered requests without explicit permission', async () => {
  for (const enabled of [false, true]) {
    let count = 0;
    await withProvider('dnssuper', () => {
      count++;
      return Response.json({ tool: 'domain-availability', target: 'other.net', status: 'ok',
        data: { name: 'sample.com', verdict: 'taken', source: 'whois' } });
    }, async call => {
      const { comparison } = await call('compare_domain_prices', { domain: 'sample.com' });
      assert.equal(comparison.consensusAvailable, null);
      if (enabled) assert.equal(comparison.status, 'failed');
    }, { DOMAIN_METERED_PROVIDERS: enabled ? 'dnssuper' : '' });
    assert.equal(count, Number(enabled));
  }
});
