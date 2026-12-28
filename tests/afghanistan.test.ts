import { createHash, createHmac } from 'node:crypto';
import assert from 'node:assert/strict';
import test from 'node:test';
import { withProvider } from './helpers.js';

// Synthetic variants of https://www.domain.af/developers/docs/domains and /sandbox.
const tool = 'compare_domain_prices';
const domain = 'sample.com.af';
const data = { domain: 'Sample.COM.AF.', status: 'available', available: true,
  pricing: { amount: '28.50', currency: 'USD' } };

test('Domain.af signs a one-year exact check and preserves the reseller amount', async () => {
  const requests: Request[] = [];
  await withProvider('domain-af', req => {
    requests.push(req);
    return Response.json({ success: true, data });
  }, async call => {
    const { comparison } = await call(tool, { domain });
    assert.equal(comparison.availabilitySignals[0].source, 'domain-af');
    assert.equal(comparison.availabilitySignals[0].upstream, 'nic.af');
    assert.equal(comparison.consensusAvailable, true);
    assert.equal(comparison.cheapestQuote.registrar, 'domain-af');
    assert.equal(comparison.cheapestQuote.exact, true);
    assert.equal(comparison.cheapestQuote.totalInitialCost, 28.5);
    assert.equal(comparison.cheapestQuote.currency, 'USD');
    assert.equal((await call(tool, { domain: 'sample.com' })).comparison.status, 'unsupported');
  });
  assert.equal(requests.length, 1);
  const [request] = requests;
  assert.equal(request.url, 'https://www.domain.af/api/v1/domains/check');
  assert.equal(request.method, 'POST');
  const body = await request.text();
  assert.deepEqual(JSON.parse(body), { domain, years: 1 });
  const header = (name: string) => request.headers.get('X-DomainAf-' + name);
  assert.equal(header('Key'), 'fixture');
  assert.equal(header('Secret'), null);
  assert.match(header('Nonce')!, /^[0-9a-f]{32}$/);
  assert.match(header('Timestamp')!, /^\d{10}$/);
  const digest = createHash('sha256').update(body).digest('hex');
  const signed = 'POST\n/api/v1/domains/check\n\n' + header('Timestamp') + '\n' + header('Nonce') + '\n' + digest;
  assert.equal(header('Signature'), createHmac('sha256', 'fixture').update(signed).digest('hex'));
});

test('Domain.af sandbox responses never confirm a name or supply a price', async () => {
  let path;
  await withProvider('domain-af', req => {
    path = new URL(req.url).pathname;
    return Response.json({ success: true, sandbox: true, data });
  }, async call => {
    const { comparison } = await call(tool, { domain });
    assert.equal(comparison.status, 'unknown');
    assert.equal(comparison.quotes.length, 0);
    assert.match(comparison.availabilitySignals[0].note, /sandbox/);
  }, { DOMAINAF_KEY: 'daf_test_fixture' });
  assert.equal(path, '/api/sandbox/v1/domains/check');
});

test('Domain.af rejects conflicting checks, mismatched names and invalid amounts', async () => {
  const rows = [{ ...data, status: 'registered' }, { ...data, domain: 'different.af' },
    { ...data, pricing: { amount: '', currency: 'USD' } }];
  await withProvider('domain-af', () => Response.json({ success: true, data: rows.shift() }), async call => {
    for (const status of ['unknown', 'failed', 'available']) {
      const { comparison } = await call(tool, { domain });
      assert.equal(comparison.status, status);
      assert.equal(comparison.quotes.length, 0);
    }
  });
});
