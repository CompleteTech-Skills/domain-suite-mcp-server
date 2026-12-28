import assert from 'node:assert/strict';
import { test } from 'node:test';
import { withProvider } from './helpers.js';

// Synthetic fixtures from domainStatus, EuroDNS User OpenAPI v1, Agent v2,
// LogicBoxes, Gateway Postman Domain Check and the Gateway SRS WHMCS module
// linked in docs/providers/icann-ei.json. No provider requests.
const domains = ['first.com', 'second.com', 'omitted.com'];
const inputs = { query: 'Sample', domains };
type Item = { domain: string; availability: boolean | null; availabilitySignals: any[]; quotes: any[] };
function byName(ranking: Item[], domain: string) {
  const item = ranking.find(r => r.domain === domain);
  assert.ok(item);
  return item;
}

test('http.net posts native list and preserves unknown registry provenance, omissions and restricted names', async () => {
  const requests: [string, string, boolean, string[]][] = [];
  await withProvider('http-net', async req => {
    const data = await req.json();
    requests.push([req.url, req.method, data.authToken === process.env.HTTP_NET_TOKEN, data.domainNames]);
    return Response.json({
      status: 'success', responses: [
        { domainName: 'SECOND.COM.', status: 'suffixCannotBeRegistered' },
        { domainName: 'extra.com', status: 'alreadyRegistered' },
        { domainName: 'first.com', status: 'available' },
      ],
    });
  }, async call => {
    const { ranking } = await call('assess_domain_candidates', inputs);
    const first = byName(ranking, domains[0]);
    assert.equal(first.availability, null);
    const { status, evidence, source } = first.availabilitySignals[0];
    assert.deepEqual([status, evidence, source], ['available', 'registrar', 'http-net']);
    assert.equal(byName(ranking, domains[1]).availabilitySignals[0].status, 'restricted');
    assert.equal(byName(ranking, domains[2]).availabilitySignals[0].status, 'failed');
  });
  assert.deepEqual(requests, [['https://partner.http.net/api/domain/v1/json/domainStatus', 'POST', true, domains]]);
});

test('EuroDNS user DAS requires both headers and accepts boolean data only', async () => {
  const requests: unknown[] = [];
  await withProvider('eurodns', async req => {
    requests.push([req.url, req.method, req.headers.get('X-APP-ID') === process.env.EURODNS_APP_ID,
      req.headers.get('X-API-KEY') === process.env.EURODNS_API_KEY, await req.json()]);
    return Response.json([
      { domainName: 'OMITTED.COM', available: 'false' },
      { domainName: 'second.com', available: false },
      { domainName: 'first.com', available: true },
    ]);
  }, async call => {
    const { ranking } = await call('assess_domain_candidates', inputs);
    const first = byName(ranking, domains[0]).availabilitySignals[0];
    assert.deepEqual([first.status, first.available, first.source], ['available', null, 'eurodns']);
    assert.equal(byName(ranking, domains[1]).availability, false);
    assert.equal(byName(ranking, domains[2]).availabilitySignals[0].status, 'failed');
  });
  assert.deepEqual(requests, [
    ['https://rest-api.eurodns.com/das/available-domain-names', 'POST', true, true, { domainNames: domains }],
  ]);
});

function agentReply(type: 'domain' | 'tld', rows: string) {
  return new Response('<response xmlns:' + type + '="http://www.eurodns.com/' + type + '">' +
    '<result code="1000"/><resData>' + rows + '</resData></response>');
}

test('EuroDNS Agent handles double encoding, mixed batch codes and same-currency TLD fees', async () => {
  const requests: unknown[] = [];
  await withProvider('eurodns-agent', async req => {
    const expected = Buffer.from(process.env.EURODNS_AGENT_LOGIN + ':' + process.env.EURODNS_AGENT_PASSWORD).toString('base64');
    const xml = decodeURIComponent(new URLSearchParams(await req.text()).get('xml')!);
    requests.push([req.url, req.method, req.headers.get('Authorization') === 'Basic ' + expected,
      Array.from(xml.matchAll(/<(?:domain|tld):name>([^<]+)</g), item => item[1])]);
    if (xml.includes('<tld:info>')) return agentReply('tld',
      '<tld:name>COM</tld:name><tld:minSubPeriod>1</tld:minSubPeriod>' +
      '<tld:annualFee currency="EUR">8.50</tld:annualFee><tld:setupFee currency="EUR">2.00</tld:setupFee>' +
      '<tld:renewalFee currency="EUR">11</tld:renewalFee><tld:transferFee currency="GBP">1</tld:transferFee>');
    return agentReply('domain', '<domain:check>' +
      '<domain:cd><domain:name avail="false">second.com</domain:name><domain:reason code="200">Taken</domain:reason></domain:cd>' +
      '<domain:cd><domain:name avail="true">first.com</domain:name><domain:reason code="100">Free</domain:reason></domain:cd>' +
      '<domain:cd><domain:name avail="true">omitted.com</domain:name><domain:reason code="231">Echo</domain:reason></domain:cd>' +
      '</domain:check>');
  }, async call => {
    const { ranking } = await call('assess_domain_candidates', inputs);
    const first = byName(ranking, domains[0]);
    const signal = first.availabilitySignals[0];
    assert.deepEqual([signal.available, signal.status, signal.source, signal.upstream],
      [null, 'available', 'eurodns-agent', 'eurodns']);
    assert.equal(byName(ranking, domains[1]).availabilitySignals[0].status, 'registered');
    assert.equal(byName(ranking, domains[2]).availabilitySignals[0].status, 'failed');
    const q = first.quotes[0];
    assert.deepEqual([q.registrar, q.exact, q.currency, q.registrationCost, q.renewalCost, q.transferCost, q.mandatoryFees],
      ['eurodns-agent', false, 'EUR', 10.5, 11, undefined, 2]);
  });
  const endpoint = 'https://secure.api-eurodns.com:20015/v2/index.php';
  assert.deepEqual(requests, [[endpoint, 'POST', true, domains], [endpoint, 'POST', true, ['com']]]);
});

test('HTTP registrar error does not expose upstream content', async () => {
  await withProvider('http-net', async () => Response.json({ status: 'error', message: 'unsafe-echo' }), async call => {
    const data = await call('compare_domain_prices', { domain: 'sample.com' });
    assert.equal(data.comparison.availabilitySignals[0].status, 'failed');
    assert.ok(!JSON.stringify(data).includes('unsafe-echo'));
  });
});

test('Heberjahiz isolates reseller credentials and preserves shared registry and market attribution', async () => {
  const requests: string[] = [];
  let isolated = true;
  await withProvider('heberjahiz', req => {
    const url = new URL(req.url);
    isolated &&= req.method === 'GET' && url.searchParams.get('api-key') === process.env.HEBERJAHIZ_API_KEY &&
      url.searchParams.get('auth-userid') === process.env.HEBERJAHIZ_USER_ID;
    requests.push(url.hostname + url.pathname);
    switch (url.pathname) {
      case '/api/domains/available.json':
        return Response.json(Object.fromEntries(url.searchParams.getAll('domain-name').map(label =>
          [label + '.com', label === 'first'
            ? { status: 'available', costHash: { create: '120', sellingCurrencySymbol: 'MAD' } }
            : { status: 'regthroughus' }])));
      case '/api/products/reseller-cost-price.json':
        return Response.json({ domcno: { addnewdomain: { 1: 15 } } });
      case '/api/domains/v5/suggest-names.json':
        return Response.json({ 'sample.com': 'available' });
      case '/api/domains/premium/available.json':
        return Response.json({ 'sample.com': '500' });
      default:
        return new Response(null, { status: 400 });
    }
  }, async call => {
    const { ranking } = await call('assess_domain_candidates', inputs);
    const item = byName(ranking, domains[0]);
    const signal = item.availabilitySignals[0];
    assert.deepEqual([signal.source, signal.status, signal.upstream], ['heberjahiz', 'premium', 'logicboxes']);
    const q = item.quotes[0];
    assert.deepEqual([q.registrar, q.currency, q.reportedAmount, q.exact], ['heberjahiz', 'MAD', 120, true]);
    const estimate = byName(ranking, domains[1]).quotes[0];
    assert.deepEqual([estimate.registrationCost, estimate.exact, estimate.registrar], [15, false, 'heberjahiz']);
    const { results } = await call('discover_domain_options', {
      query: 'sample', tlds: ['com'], includeUnavailable: true,
    });
    assert.ok(results.find((r: Item) => r.domain === 'sample.com').suggestedBy.includes('heberjahiz'));
    const { listings } = await call('search_domain_listings', { query: 'sample', tlds: ['com'] });
    assert.deepEqual([listings[0].domain, listings[0].provider, listings[0].price], ['sample.com', 'heberjahiz', 500]);
  }, { LOGICBOXES_API_KEY: 'other-fixture' });
  assert.ok(isolated);
  assert.equal(requests[0], 'domaincheck.httpapi.com/api/domains/available.json');
  assert.equal(requests.at(-1), 'domaincheck.httpapi.com/api/domains/premium/available.json');
});

test('Gateway SRS preserves EPP prices, unreported currencies and matching standard catalog items', async () => {
  const requests: string[] = [];
  let auth = true;
  await withProvider('gateway-srs', async req => {
    auth &&= req.headers.get('Authorization') === 'Bearer ' + process.env.GATEWAY_SRS_TOKEN;
    requests.push(req.method + ' ' + req.url);
    if (req.method === 'GET') return Response.json({ count: 3, results: [
      { tld: 'community', action: 'new', product_code: 'community_new', price: 1, currency: 'USD' },
      { tld: 'com', action: 'new', product_code: 'com_closed_new', price: 2, currency: 'USD' },
      { tld: 'com', action: 'new', product_code: 'com_new', price: '140.50', currency: 'ZAR' },
    ] });
    const { name } = await req.json();
    if (name === domains[0]) return Response.json({
      results: [{ name, avail: '1', reason: "Domain reserved. Reason: 'Premium'" }],
      charge: { category: 'premium', action: { create: '161.0000', renew: '14.5' } },
    });
    if (name === domains[1]) return Response.json({
      results: [{ name, avail: 1 }],
      fee_commands: [{ name, command: 'create', currency: 'ZAR', fees: [{ '#text': '175.23' }, '0.12'] }],
    });
    return Response.json({ results: [{ name, avail: 0, reason: 'In Use' }] });
  }, async call => {
    const { ranking } = await call('assess_domain_candidates', inputs);
    const first = byName(ranking, domains[0]);
    const signal = first.availabilitySignals[0];
    assert.deepEqual([signal.status, signal.evidence, signal.source], ['premium', 'registry', 'gateway-srs']);
    const q = first.quotes[0];
    assert.deepEqual([q.registrar, q.exact, q.currency, q.registrationCost, q.renewalCost, q.premium],
      ['gateway-srs', true, 'UNKNOWN', 161, 14.5, true]);
    const second = byName(ranking, domains[1]);
    assert.equal(second.availability, true);
    assert.deepEqual([second.quotes[0].registrationCost, second.quotes[0].currency], [175.35, 'ZAR']);
    const third = byName(ranking, domains[2]);
    assert.equal(third.availabilitySignals[0].status, 'registered');
    const catalog = third.quotes[0];
    assert.deepEqual([catalog.registrar, catalog.exact, catalog.registrationCost], ['gateway-srs', false, 140.5]);
  });
  assert.ok(auth);
  assert.deepEqual(requests, [
    ...domains.map(() => 'POST https://api.gatewaysrs.com/api/registry/domains/check/'),
    'GET https://api.gatewaysrs.com/portal/billing/pricelist-current/?tld=com&fetch_all=true',
  ]);
});

test('Gateway rejects conflicting fee and charge extensions and incomplete price catalogs', async () => {
  await withProvider('gateway-srs', req => Response.json(req.method === 'GET' ? { count: 2, results: [] } : {
    results: [{ name: domains[0], avail: '1' }],
    charge: { category: 'standard', currency: 'EUR', action: { create: '5' } },
    fee_commands: [{ command: 'create', currency: 'EUR', fees: ['10'] }],
  }), async call => {
    const { comparison } = await call('compare_domain_prices', { domain: domains[0] });
    assert.equal(comparison.availabilitySignals[0].status, 'failed');
    assert.equal(comparison.quotes.length, 0);
  });
});
