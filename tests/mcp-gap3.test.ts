import assert from 'node:assert/strict';
import test from 'node:test';
import { mockMcp } from './fixtures/mcp/mock.js';
import { withProvider } from './helpers.js';

// Fabricated envelopes from documented examples and vendor source snapshots in
// docs/sources/mcp-gap3.json. No provider sessions or live domain checks.
const domain = 'sample.com';
const assess = 'assess_domain_candidates';
const compare = 'compare_domain_prices';
const discovery = 'discover_domain_options';

test('Quant Agent Shop sends one explicit public name for registration evidence only', async () => {
  const seen: string[] = [];
  const stamp = new Date().toISOString();
  const reply = (req: Request) => {
    seen.push(req.url);
    return Response.json({ domain, unavailable: [], registration: {
      registered: seen.length !== 2, retrieved_at: seen.length === 3 ? '2000-01-01T00:00:00Z' : stamp,
    } });
  };
  await withProvider('quantagentshop', reply, async call => {
    const res = await call(compare, { domain });
    assert.match(res.coverage.issues[0].reason, /consent/);
  });
  await withProvider('quantagentshop', reply, async call => {
    await call(discovery, { query: 'sample', tlds: ['com'] });
    await call(assess, { query: 'sample', domains: [domain, 'sample.net'] });
    assert.equal(seen.length, 0);
    const check = async () => (await call(compare, { domain })).comparison;
    const row = await check();
    assert.equal(row.status, 'registered');
    assert.equal(row.availabilitySignals[0].source, 'quantagentshop');
    assert.equal(row.availabilitySignals[0].checkedAt, stamp);
    assert.equal((await check()).consensusAvailable, null);
    assert.equal((await check()).consensusAvailable, null);
    await check(); await check();
    assert.equal((await check()).status, 'failed');
    assert.equal(seen.length, 5);
    assert.ok(seen.every(url => url === 'https://quantagentshop.com/demo/domain-lookup?domain=sample.com&parts=registration'));
  }, { QUANTAGENTSHOP_PUBLIC_SEARCH: 'true' });
});

test('Dbrij public catalogues contribute native ideas and one-year NGN prices', async () => {
  const body: any[] = [];
  await withProvider('dbrij', async req => {
    body.push([req.method, req.url, req.headers.has('Authorization'), await req.json()]);
    const { query, scope } = body.at(-1)[3];
    return Response.json({ success: true, data: [{
      domain: query.includes('.') ? query : 'sampleplus.' + (scope === 'ng' ? 'com.ng' : 'com'),
      available: true, premium: false, registrable: true, priceNgnMinor: 100005, renewPriceNgnMinor: 200050,
    }] });
  }, async call => {
    const { results } = await call(discovery, { query: 'sample', tlds: ['com.ng'], maxResults: 2, maxBaseNames: 1 });
    const choice = results.find((r: any) => r.domain === 'sampleplus.com.ng');
    assert.deepEqual(choice.suggestedBy, ['dbrij']);
    assert.equal(choice.availability, null);
    const q = choice.quotes[0];
    assert.deepEqual([q.registrar, q.exact, q.registrationCost, q.renewalCost, q.currency], ['dbrij', true, 1000.05, 2000.5, 'NGN']);
    assert.deepEqual(body[0], ['POST', 'https://api.dbrij.com/api/v1/domains/search', false, { query: 'sample', scope: 'ng' }]);
    await call(compare, { domain });
    assert.deepEqual(body.at(-1)[3], { query: domain, scope: 'global' });
  });
});

test('Dbrij partner checks use one batch, mark unsupported premium and reject invalid currency', async () => {
  let args: unknown;
  await withProvider('dbrij-partner', async req => {
    args = [req.url, req.method, req.headers.get('authorization'), await req.json()];
    const row = { available: true, premium: false, priceMinor: 150300, currency: 'NGN', renewalMinor: 150600 };
    return Response.json({ success: true, data: [
      { ...row, domain: 'sample.net', premium: true }, { ...row, domain },
      { ...row, domain: 'sample.org', currency: 'USD' },
    ] });
  }, async call => {
    const domains = [domain, 'sample.net', 'sample.org'];
    const { ranking, coverage } = await call(assess, { query: 'sample', domains });
    const get = (d: string) => ranking.find((r: any) => r.domain === d);
    assert.deepEqual(args, ['https://api.dbrij.com/api/v1/partner/domains/check', 'POST', 'Bearer fixture', { domains }]);
    assert.equal(get(domain).quotes[0].registrar, 'dbrij-partner');
    assert.equal(get(domain).quotes[0].totalInitialCost, 1503);
    assert.equal(get(domain).quotes[0].currency, 'NGN');
    assert.equal(get('sample.net').status, 'restricted');
    assert.equal(get('sample.org').status, 'failed');
    assert.ok(coverage.partial);
  });
});

test('Winnr MCP checks a reordered list anonymously with live amounts of unknown term', async () => {
  const requests: Request[] = [];
  const domains = [domain, 'sample.org'];
  let payload: unknown;
  const peer = mockMcp({ winnr_search_domains_bulk(args) {
    payload = args;
    return JSON.stringify({ data: { results: [
      { domain: 'sample.org', available: false }, { domain, available: true, price: 15 },
    ] } });
  } });
  await withProvider('winnr', req => { requests.push(req); return peer(req); }, async call => {
    const { ranking } = await call(assess, { domains, query: 'sample' });
    assert.deepEqual(payload, { domains });
    assert.ok(requests.every(req => req.url === 'https://mcp.winnr.app/mcp' && !req.headers.has('authorization')));
    assert.equal(requests.at(-1)?.method, 'DELETE');
    const row = ranking.find((r: any) => r.domain === domain);
    assert.equal(row.quotes[0].registrar, 'winnr');
    assert.equal(row.quotes[0].reportedAmount, 15);
    assert.equal(row.quotes[0].totalInitialCost, undefined);
    assert.equal(row.availability, null);
    assert.equal(ranking.find((r: any) => r.domain === 'sample.org').availability, false);
  });
});
