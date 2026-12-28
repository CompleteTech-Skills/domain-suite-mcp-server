import test from 'node:test';
import assert from 'node:assert/strict';
import { withProvider } from './helpers.js';

// Synthetic KmerHosting production-shaped envelope. Public schema and limits
// https://kmerhosting.com/docs/developer/domain-search-api
test('KmerHosting sends no credentials and handles ordered, missing and unsupported results', async () => {
  const domains = ['first.com', 'second.cm', 'omitted.net', 'unsupported.ai'];
  const requests: Request[] = [];
  await withProvider('kmerhosting', req => {
    requests.push(req);
    return Response.json({ registrarEnvironment: 'production', results: [
      { domainName: 'SECOND.CM.', registrar: { status: 'available', available: true, isPremium: true } },
      { domainName: 'first.com', registrar: { status: 'unavailable', available: false } },
      { domainName: 'unsupported.ai', registrar: { status: 'unsupported' } },
    ] });
  }, async call => {
    const { ranking, coverage } = await call('assess_domain_candidates', { query: 'first', domains });
    const rows = domains.map(name => ranking.find((r: any) => r.domain === name));
    assert.deepEqual(rows.map(r => r.availabilitySignals[0].status), ['unavailable', 'premium', 'failed', 'unsupported']);
    assert.equal(rows[1].availability, null);
    assert.equal(rows[0].availabilitySignals[0].source, 'kmerhosting');
    assert.equal(coverage.partial, true);
  });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].method, 'POST');
  assert.equal(requests[0].url, 'https://api.kmerhosting.com/api/domain-search');
  assert.deepEqual(await requests[0].json(), { domains });
  assert.equal(requests[0].headers.has('authorization'), false);
});

// APIFreaks v1 single + suggestions, v2 bulk. Fabricated names and values
// follow the three official API references in docs/providers/independent.json.
test('APIFreaks isolates the credential and validates success on partial v2 results', async () => {
  let calls = 0;
  await withProvider('apifreaks', async req => {
    calls++;
    assert.equal(req.headers.get('x-apikey'), 'fixture');
    const url = new URL(req.url);
    assert.equal(url.hostname, 'api.apifreaks.com');
    assert.equal(url.searchParams.get('source'), 'whois');
    assert.ok(!url.search.includes('fixture'));
    if (req.method === 'GET') {
      assert.equal(url.pathname, '/v1.0/domain/availability');
      return Response.json({ domain: url.searchParams.get('domain'), domainAvailability: true });
    }
    assert.equal(url.pathname, '/v2.0/domain/availability');
    const { domainNames } = await req.json();
    assert.deepEqual(domainNames, ['first.com', 'second.net', 'third.com', 'missing.net']);
    return Response.json({ bulk_domain_availability_response: [
      { domain: 'second.net', status: true, availability: 'UNAVAILABLE', lifecycle_stage: 'registered' },
      { domain: 'first.com', status: false, availability: 'AVAILABLE' },
      { domain: 'third.com', status: true, availability: 'AVAILABLE' },
    ] }, { status: 206 });
  }, async call => {
    const { comparison } = await call('compare_domain_prices', { domain: 'first.com' });
    assert.equal(comparison.consensusAvailable, null);
    const domains = ['first.com', 'second.net', 'third.com', 'missing.net'];
    const { ranking, coverage } = await call('assess_domain_candidates', { query: 'first', domains });
    const signals = domains.map(domain => ranking.find((r: any) => r.domain === domain).availabilitySignals[0]);
    assert.deepEqual(signals.map(s => s.status), ['failed', 'registered', 'unknown', 'failed']);
    assert.ok(signals.every(s => s.source === 'apifreaks'));
    assert.ok(signals.slice(0, 3).every(s => s.evidence === 'whois'));
    assert.match(signals[3].note, /omitted/);
    assert.ok(coverage.partial);
  }, { APIFREAKS_SOURCE: 'whois' });
  assert.equal(calls, 2);
});

test('APIFreaks suggestions use a canonical seed and DNS cannot confirm availability', async () => {
  await withProvider('apifreaks', async req => {
    const url = new URL(req.url);
    assert.equal(url.searchParams.get('source'), 'dns');
    if (req.method === 'GET') {
      assert.equal(url.pathname, '/v1.0/domain/availability/suggestions');
      assert.equal(url.searchParams.get('domain'), 'sampleword.dev');
      assert.equal(url.searchParams.get('count'), '2');
      assert.equal(url.searchParams.get('sug'), 'true');
      return Response.json({ domain_available_response: [
        { domain: 'named.dev', domainAvailability: true },
        { domain: 'taken.dev', domainAvailability: false },
      ] });
    }
    const { domainNames } = await req.json();
    return Response.json({ bulk_domain_availability_response: domainNames.map((domain: string) =>
      ({ domain, availability: 'AVAILABLE', status: true })) });
  }, async call => {
    const { results } = await call('discover_domain_options',
      { query: 'sample word', tlds: ['dev'], maxBaseNames: 1, maxResults: 2 });
    assert.deepEqual(results.find((r: any) => r.domain === 'named.dev').suggestedBy, ['apifreaks']);
    assert.ok(results.every((r: any) => r.availability === null));
  });
});
