import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { withProvider } from './helpers.js';

// Offline examples constructed from the branded HTTP API and upstream
// reseller cost schemas linked in docs/providers/repeat-oz.json.
test('Vebonix keeps reseller pricing separate and uses LogicBoxes for verification', async () => {
  const requests: URL[] = [];
  await withProvider('vebonix', req => {
    const url = new URL(req.url);
    requests.push(url);
    switch (url.pathname) {
      case '/api/domains/available.json':
        return Response.json({
          'SAMPLELAB.COM.': { status: 'regthroughothers' },
          'sample.com': { status: 'available', costHash: { sellingCurrencySymbol: 'GBP', create: '84.37' } },
        });
      case '/api/products/reseller-cost-price.json':
        return Response.json({ domcno: { addnewdomain: { 1: '12' } } });
      case '/api/domains/v5/suggest-names.json':
        return Response.json({ 'samplelab.com': 'available', 'samplelab.net': 'available' });
      case '/api/domains/premium/available.json':
        return Response.json({ 'samplesale.com': '300' });
      default:
        return new Response(null, { status: 400 });
    }
  }, async call => {
    const domains = ['sample.com', 'samplelab.com', 'absent.com'];
    const { ranking } = await call('assess_domain_candidates', { domains, query: 'sample' });
    const row = (domain: string) => ranking.find((r: any) => r.domain === domain);
    const [signal] = row(domains[0]).availabilitySignals;
    assert.deepEqual([signal.source, signal.upstream, signal.status], ['vebonix', 'logicboxes', 'premium']);
    const [quote] = row(domains[0]).quotes;
    assert.deepEqual([quote.registrar, quote.exact, quote.reportedAmount, quote.currency], ['vebonix', true, 84.37, 'GBP']);
    assert.equal(row(domains[1]).status, 'registered');
    const [estimate] = row(domains[1]).quotes;
    assert.deepEqual([estimate.registrar, estimate.exact, estimate.registrationCost, estimate.currency],
      ['vebonix', false, 12, 'UNKNOWN']);
    assert.equal(row(domains[2]).status, 'failed');
    const brief = { query: 'sample', tlds: ['com'] };
    const { results } = await call('discover_domain_options', { ...brief, maxBaseNames: 1, maxResults: 5, includeUnavailable: true, shareBrief: true });
    const suggested = results.find((r: any) => r.domain === 'samplelab.com');
    assert.deepEqual(suggested.suggestedBy, ['vebonix']);
    assert.equal(suggested.status, 'registered');
    assert.ok(results.every((r: any) => r.domain.endsWith('.com')));
    const { listings } = await call('search_domain_listings', brief);
    const [sale] = listings;
    assert.deepEqual([sale.provider, sale.domain, sale.price, sale.currency], ['vebonix', 'samplesale.com', 300, 'UNKNOWN']);
  });
  assert.equal(requests[0].origin, 'https://domaincheck.httpapi.com');
  assert.deepEqual(requests[0].searchParams.getAll('domain-name'), ['sample', 'samplelab', 'absent']);
  assert.equal(requests[0].searchParams.get('tlds'), 'com');
  assert.ok(requests.every(u => u.searchParams.get('auth-userid') === 'fixture' && u.searchParams.get('api-key') === 'fixture'));
  assert.equal(requests.at(-1)?.searchParams.get('key-word'), 'sample');
});

// Synthetic v1 envelopes from pointergr/api-example, including the PHP
// client's action-specific login and domainCheck signing rules.
test('Pointer signs its reseller session, constrains the suffix product and closes on error', async () => {
  const sent: string[] = [];
  const digest = (s: string) => createHash('md5').update(s).digest('hex');
  await withProvider('pointer-gr', async req => {
    const payload = await req.text();
    sent.push(payload);
    if (req.url !== 'https://www.pointer.gr/api' || req.method !== 'POST' || req.headers.get('testserver') !== '0')
      return new Response(null, { status: 400 });
    const content = payload.includes('<login>') ? '<login><key>tmp</key></login>' :
      payload.includes('<domain-check>') ? '<domain-check><result>' +
        '<item><domain>second.gr</domain><available>0</available></item>' +
        '<item><domain>sample.gr</domain><available>1</available></item></result></domain-check>' :
        '<logout/>';
    if (payload.includes('<domain>invalid</domain>')) return new Response('<pointer>invalid');
    return new Response('<pointer><code>200</code>' + content + '</pointer>');
  }, async call => {
    const domains = ['sample.gr', 'second.gr', 'omitted.gr', 'third.eu'];
    const { ranking } = await call('assess_domain_candidates', { query: 'sample', domains });
    const signals = domains.map(d => ranking.find((r: any) => r.domain === d).availabilitySignals[0]);
    assert.ok(signals.every(s => s.source === 'pointer-gr'));
    assert.deepEqual(signals.map(s => s.status), ['available', 'unavailable', 'failed', 'failed']);
    const { comparison } = await call('compare_domain_prices', { domain: 'invalid.gr' });
    assert.equal(comparison.status, 'failed');
  });
  assert.equal(sent.length, 7);
  assert.ok(sent[0].includes('<password>' + digest('fixture') + '</password>'));
  assert.ok(sent[1].includes('<chksum>' + digest('fixturefixturedomainChecktmp') + '</chksum>'));
  assert.ok(sent[1].includes('<tld>.gr</tld>') && sent[1].includes('<domain>second</domain>'));
  assert.ok(!sent[2].includes('<domain>second</domain>') && sent[2].includes('<tld>.eu</tld>'));
  for (const index of [3, 6]) assert.ok(sent[index].includes('<logout>') && sent[index].includes('<key>tmp</key>'));
});

// HVN OpenAPI 1.0.0 WhoisView, WhoisExpand and BulkLine narrowed to the
// metadata needed for evidence. No raw records or registrant fields.
test('who.com.vn matches out-of-order NDJSON by index and domain and does not confirm availability', async () => {
  const domains = ['sample.vn', 'second.com.vn', 'omitted.vn', 'invalid.vn'];
  const fetched_at = new Date().toISOString();
  const record = (domain: string, status: string) => ({
    kind: 'single', domain, status, source: 'netvn', fetched_at, cached: false, stale: false, unconfirmed: false,
  });
  const requests: Request[] = [];
  await withProvider('who-vn', req => {
    requests.push(req);
    if (req.url.endsWith('domain=sample')) return Response.json({
      kind: 'expand', label: 'sample', results: [record(domains[0], 'available'), record('sample.com', 'available')],
    });
    if (req.method === 'GET') return Response.json(record(domains[0], 'registered'));
    const row = (index: number, domain: string, status: string) => ({
      type: 'row', index, input: domains[index], result: record(domain, status),
    });
    return new Response([
      { type: 'meta', domains }, row(1, domains[1], 'registered'), row(0, domains[0], 'available'),
      row(3, domains[2], 'registered'), { type: 'done' },
    ].map(line => JSON.stringify(line)).join('\n'));
  }, async call => {
    const { ranking } = await call('assess_domain_candidates', { query: 'sample', domains });
    const signals = domains.map(d => ranking.find((r: any) => r.domain === d).availabilitySignals[0]);
    assert.ok(signals.every(s => s.source === 'who-vn'));
    assert.deepEqual(signals.map(s => s.status), ['unknown', 'registered', 'failed', 'failed']);
    assert.equal(signals[0].available, null);
    assert.equal(signals[1].upstream, 'whois.net.vn');
    assert.equal(signals[1].checkedAt, fetched_at);
    const { results } = await call('discover_domain_options', {
      query: 'sample', tlds: ['vn'], maxBaseNames: 1, maxResults: 1, includeUnavailable: true, shareBrief: true,
    });
    assert.deepEqual(results[0].suggestedBy, ['who-vn']);
    assert.equal(results[0].status, 'registered');
  }, { WHO_VN_API_KEY: 'fixture' });
  assert.equal(requests[0].url, 'https://who.com.vn/api/v1/whois/bulk');
  assert.deepEqual(await requests[0].json(), { domains });
  assert.ok(requests.every(r => r.headers.get('Authorization') === 'Bearer fixture'));
});

test('public who.com.vn drops stale claims, protects raw records and enforces its local quota', async () => {
  const requests: Request[] = [];
  await withProvider('who-vn', req => {
    requests.push(req);
    return Response.json({
      kind: 'single', domain: 'sample.vn', status: 'registered', source: 'rdap',
      fetched_at: new Date().toISOString(), cached: true, stale: true, unconfirmed: false,
      raw: 'discard-this-field',
    });
  }, async call => {
    for (let i = 0; i < 6; i++) {
      const { comparison } = await call('compare_domain_prices', { domain: 'sample.vn' });
      assert.equal(comparison.status, i === 5 ? 'failed' : 'unknown');
      assert.ok(!JSON.stringify(comparison).includes('discard-this-field'));
    }
  });
  assert.equal(requests.length, 5);
  assert.ok(requests.every(r => !r.headers.has('Authorization')));
});
