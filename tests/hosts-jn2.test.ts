import assert from 'node:assert/strict';
import test from 'node:test';
import { withProvider } from './helpers.js';

// Handwritten synthetic envelopes based on the Dutch v2 operation tables
// and the PHP/cURL responses linked in docs/providers/hosts-jn2.json.
test('NextName uses the wholesale batch, matches reordered results and keeps premium fees out of annual prices', async () => {
  const requests: Request[] = [];
  await withProvider('nextname', request => {
    requests.push(request);
    if (request.method === 'GET') return Response.json({ data: [
      { tld: 'com', pricing_standard: [{ period: 12, register: 1, currency: 'USD' }] },
      { tld: 'nl', pricing_standard: [{ period: 12, register: 9, renew: 11, transfer: 4, currency: 'EUR' },
        { period: 24, register: 18, renew: 22, currency: 'EUR' }],
        pricing_promos: [
          { period: 12, types: ['register'], date_start: '2000-01-01T00:00:00Z',
            date_end: '2099-12-31T00:00:00Z', price: 5, currency: 'EUR' },
          { period: 12, types: ['register'], date_start: '2000-01-01T00:00:00Z',
            date_end: '2001-12-31T00:00:00Z', price: 2, currency: 'EUR' },
        ] },
    ] });
    return Response.json({ data: [
      { domain_name: 'claimed.nl', status: 'registered', location: 'external', premium_domain: false },
      { domain_name: 'Choice.blog.', status: 'free', premium_domain: true, premium_price: {
        register: { currency: 'USD', price: 210.25 }, renew: { currency: 'USD', price: 211 },
        transfer: { currency: 'EUR', price: 190 },
      } },
      { domain_name: 'plain.nl', status: 'free', premium_domain: false },
    ] });
  }, async call => {
    const { ranking, coverage } = await call('assess_domain_candidates', {
      query: 'shop', domains: ['choice.blog', 'plain.nl', 'claimed.nl'],
    });
    assert.equal(coverage.partial, false);
    assert.equal(requests.length, 2);
    assert.equal(requests[0].url, 'https://api.nextname.nl/v2/domain-availability');
    assert.equal(requests[0].method, 'POST');
    assert.equal(requests[0].headers.get('Content-Type'), 'application/json');
    assert.deepEqual(await requests[0].json(), { domain_names: ['choice.blog', 'plain.nl', 'claimed.nl'] });
    assert.equal(requests[1].url, 'https://api.nextname.nl/v2/tlds/pricing?tld=nl');
    for (const request of requests) assert.equal(request.headers.get('Authorization'), 'Bearer fixture');
    const byName = (name: string) => ranking.find((r: any) => r.domain === name);
    const choice = byName('choice.blog');
    assert.equal(choice.availabilitySignals[0].status, 'premium');
    assert.equal(choice.availabilitySignals[0].source, 'nextname');
    assert.equal(choice.availability, null);
    assert.equal(choice.quotes[0].exact, true);
    assert.equal(choice.quotes[0].registrar, 'nextname');
    assert.equal(choice.quotes[0].reportedAmount, 210.25);
    assert.equal(choice.quotes[0].registrationCost, undefined);
    assert.equal(choice.quotes[0].renewalTermCost, 211);
    assert.equal(choice.quotes[0].transferCost, undefined);
    assert.equal(choice.cheapestQuote, null);
    const standard = byName('plain.nl');
    assert.equal(standard.availability, null);
    assert.deepEqual(standard.quotes.map((q: any) => [q.registrar, q.exact, q.currency, q.registrationCost,
      q.reportedAmount, q.renewalCost, q.transferCost]), [
      ['nextname', false, 'EUR', 9, 9, 11, 4], ['nextname', false, 'EUR', undefined, 18, undefined, undefined],
      ['nextname', false, 'EUR', 5, 5, undefined, undefined],
    ]);
    assert.match(standard.quotes[2].promotion, /2099/);
    assert.equal(byName('claimed.nl').availability, false);
  });
});

test('NextName isolates omissions and errors, preserves registry reservations, and requires an IDN language', async () => {
  const sent: unknown[] = [];
  await withProvider('nextname', async request => {
    if (request.method === 'GET') return Response.json({ data: [] });
    sent.push(await request.json());
    return Response.json({ data: [
      { domain_name: 'blocked.nl', status: 'reserved' },
      { domain_name: 'error.nl', status: 'error' },
      { domain_name: 'other.nl', status: 'registered' },
    ] });
  }, async call => {
    const { ranking, coverage } = await call('assess_domain_candidates', {
      query: 'shop', domains: ['blocked.nl', 'error.nl', 'unseen.nl'],
    });
    assert.equal(coverage.partial, true);
    const status = (name: string) => ranking.find((row: any) => row.domain === name).availabilitySignals[0].status;
    assert.equal(status('blocked.nl'), 'reserved');
    assert.equal(status('error.nl'), 'failed');
    assert.equal(status('unseen.nl'), 'failed');
    const { comparison } = await call('compare_domain_prices', { domain: 'bücher.nl' });
    assert.equal(comparison.status, 'unsupported');
    assert.deepEqual(sent, [{ domain_names: ['blocked.nl', 'error.nl', 'unseen.nl'] }]);
  });
});

test('NextName accepts the documented array of premium prices and forwards the selected language', async () => {
  let body: unknown;
  await withProvider('nextname', async request => {
    body = await request.json();
    return Response.json({ data: [{
      domain_name: 'bücher.nl', status: 'free', premium_domain: true,
      premium_price: [{ type: 'registration', currency: 'EUR', price: '88.00' }],
    }] });
  }, async call => {
    const { comparison } = await call('compare_domain_prices', { domain: 'bücher.nl' });
    assert.deepEqual(body, { domain_names: ['xn--bcher-kva.nl'], idn_language: 'de' });
    assert.equal(comparison.quotes[0].reportedAmount, 88);
  }, { NEXTNAME_IDN_LANGUAGE: 'de' });
});
