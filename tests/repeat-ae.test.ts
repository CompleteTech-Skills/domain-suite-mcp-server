import assert from 'node:assert/strict';
import { test } from 'node:test';
import { withProvider } from './helpers.js';

// Synthetic values using the first-party response examples and interfaces
// cited in docs/providers/repeat-ae.json. No live queries or account data.
test('LETO partner v1 uses both headers and preserves an unpriced period on a name-specific offer', async () => {
  const calls: unknown[] = [];
  await withProvider('leto', req => {
    calls.push([req.method, req.url, req.headers.get('X-Tenant-ID') === process.env.LETO_TENANT_ID,
      req.headers.get('X-Service-Token') === process.env.LETO_SERVICE_TOKEN]);
    return Response.json({ success: true, data: {
      domain: 'SAMPLE.CO.KR.', available: true, price: 15700, currency: 'KRW',
    } });
  }, async call => {
    const { comparison } = await call('compare_domain_prices', { domain: 'sample.co.kr' });
    const signal = comparison.availabilitySignals[0];
    assert.deepEqual([signal.source, signal.status, signal.evidence, signal.available],
      ['leto', 'available', 'registrar', null]);
    const q = comparison.quotes[0];
    assert.deepEqual([q.registrar, q.exact, q.currency, q.unit, q.reportedAmount, q.totalInitialCost],
      ['leto', true, 'KRW', 'unknown', 15700, undefined]);
    assert.equal(comparison.cheapestQuote, null);
  });
  assert.deepEqual(calls, [['GET', 'https://api.leto.kr/api/v1/domains/check?domain=sample.co.kr', true, true]]);
});

test('LETO v1 TLD catalog is an estimate and cannot imply first-year costs', async () => {
  const calls: string[] = [];
  await withProvider('leto', req => {
    calls.push(req.url);
    const data = calls.length === 1 ? { domain: 'sample.kr', available: false } : {
      tld: 'kr', currency: 'KRW', rules: { registration: { min: 2 } },
      prices: { registration: 14500, renewal: 17400, transfer: 8000 },
    };
    return Response.json({ success: true, data });
  }, async call => {
    const { comparison } = await call('compare_domain_prices', { domain: 'sample.kr' });
    assert.equal(comparison.availabilitySignals[0].status, 'unavailable');
    const q = comparison.quotes[0];
    assert.deepEqual([q.registrar, q.exact, q.currency, q.minimumRegistrationYears, q.reportedAmount,
      q.renewalTermCost, q.transferCost, q.registrationCost], ['leto', false, 'KRW', 2, 14500, 17400, 8000, undefined]);
  });
  assert.deepEqual(calls, [
    'https://api.leto.kr/api/v1/domains/check?domain=sample.kr', 'https://api.leto.kr/api/v1/tlds/kr',
  ]);
});

test('LETO rejects a non-boolean availability result and an unrelated suffix', async () => {
  await withProvider('leto', () => Response.json({
    success: true, data: { domain: 'sample.kr', available: 'false', tld: 'com', prices: { registration: 5 } },
  }), async call => {
    const { comparison } = await call('compare_domain_prices', { domain: 'sample.kr' });
    assert.equal(comparison.availabilitySignals[0].status, 'failed');
    assert.deepEqual(comparison.quotes, []);
  });
});

test('Alantron AA-00201 splits the suffix and disables extra extensions for an exact check', async () => {
  const calls: unknown[] = [];
  await withProvider('alantron', req => {
    const url = new URL(req.url);
    const p = url.searchParams;
    calls.push([req.method, url.origin + url.pathname, p.get('type'), p.get('responsetype'),
      p.get('domain'), p.get('tld'), p.get('extratlds'), p.get('resellerno') === process.env.ALANTRON_RESELLER_NO,
      p.get('resellerpwd') === process.env.ALANTRON_API_PASSWORD]);
    return Response.json({ 'sample.com': { status: 'available' }, 'SAMPLE.COM.TR.': { status: 'taken' } });
  }, async call => {
    const { comparison } = await call('compare_domain_prices', { domain: 'sample.com.tr' });
    const signal = comparison.availabilitySignals[0];
    assert.deepEqual([signal.source, signal.status, signal.available], ['alantron', 'unavailable', false]);
  });
  assert.deepEqual(calls, [['GET', 'https://api.alantron.com/action.json', 'checkavailability',
    'json', 'sample', 'com.tr', 'no', true, true]]);
});

test('Alantron AA-00227 alternatives retain only matching labels and requested suffixes and are rechecked', async () => {
  const calls: unknown[] = [];
  await withProvider('alantron', req => {
    const p = new URL(req.url).searchParams;
    calls.push([p.get('domain'), p.get('tld'), p.get('extratlds')]);
    if (p.get('extratlds') === 'yes') return Response.json({
      'sample.biz': { status: 'available' }, 'other.net': { status: 'available' },
      'sample.net': { status: 'available' }, 'sample.com': { status: 'taken' },
    });
    return Response.json({ 'sample.net': { status: 'taken' } });
  }, async call => {
    const { results } = await call('discover_domain_options', {
      query: 'sample', tlds: ['com', 'net'], maxResults: 2, maxBaseNames: 1, includeUnavailable: true,
    });
    const suggested = results.filter((item: any) => item.suggestedBy.includes('alantron'));
    assert.equal(suggested.length, 1);
    assert.equal(suggested[0].domain, 'sample.net');
    assert.equal(suggested[0].availability, false);
    assert.equal(suggested[0].availabilitySignals[0].source, 'alantron');
  });
  assert.deepEqual(calls, [['sample', 'com', 'yes'], ['sample', 'net', 'no']]);
});

test('Alantron rejects a provider error without exposing its text or credentials', async () => {
  await withProvider('alantron', () => Response.json({ status: 'hata', mesaj: 'private-echo' }), async call => {
    const data = await call('compare_domain_prices', { domain: 'sample.com' });
    assert.equal(data.comparison.availabilitySignals[0].status, 'failed');
    assert.doesNotMatch(JSON.stringify(data), /private-echo|resellerpwd|fixture/);
  });
});

test('Missing credentials and disabled providers send no partner traffic', async () => {
  let calls = 0;
  for (const id of ['alantron', 'leto']) {
    for (const overrides of [
      { DOMAIN_PROVIDERS: 'rdap' }, { LETO_SERVICE_TOKEN: undefined, ALANTRON_API_PASSWORD: undefined },
    ]) {
      await withProvider(id, () => { calls++; return Response.json({}); }, async call => {
        const { coverage } = await call('compare_domain_prices', { domain: 'sample.com' });
        assert.equal(coverage.partial, true);
      }, overrides);
    }
  }
  assert.equal(calls, 0);
});
