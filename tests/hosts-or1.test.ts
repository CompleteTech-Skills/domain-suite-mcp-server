import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { withProvider } from './helpers.js';

// Synthetic responses based on the v1.4.2 public OpenAPI exports and
// WHMCS 1.0 CheckAvailability mapping recorded in docs/sources/hosts-or1.json.
const profiles = [
  ['cnobin', 'cnobin.com', 'CNOBIN'],
  ['bizcn', 'bizcn.com', 'BIZCN'],
  ['dns-com-cn', 'dns.com.cn', 'DNS_COM_CN'],
  ['west-xyz', 'west.xyz', 'WEST_XYZ'],
  ['west-cn-v4', 'west.cn'],
  ['35-com', '35.com'],
  ['365-hk', '365.hk'],
] as const;

for (const [id, site, prefix] of profiles) {
  test(id + ' signs the selected site query and reconciles suffixes in a reordered batch', async () => {
    const seen: { request: Request; body: string }[] = [];
    await withProvider(id, async request => {
      seen.push({ request, body: await request.text() });
      if (request.url.endsWith('/public/domain/price')) return Response.json({ code: 200, data: {
        cnData: [], enData: [{ suffix: '.com', buy: { 1: { 1: '80', '1_usd': 12 } }, renew: { 1: { 1: 90 } } }],
      } });
      return Response.json({ code: 200, data: prefix ? {
        success: [{ domain: 'DIARYLAB.COM.', ispremium: false }],
        fail: [{ domain: 'diarylab.net', msg: 'Domain exists' }], error: [],
      } : { results: [{ name: 'diarylab.com', allow: true }, { domain: 'diarylab.net', avail: 0 }] } });
    }, async call => {
      const { ranking } = await call('assess_domain_candidates', {
        query: 'diary lab', domains: ['diarylab.net', 'diarylab.com', 'diarylab.org'],
      });
      const byDomain = (domain: string) => ranking.find((r: any) => r.domain === domain);
      const row = byDomain('diarylab.com');
      assert.equal(row.availabilitySignals[0].source, id);
      assert.equal(row.availabilitySignals[0].status, 'available');
      assert.equal(row.availabilitySignals[0].upstream, 'West.cn');
      assert.equal(row.consensusAvailable, null);
      assert.equal(row.cheapestQuote, null);
      assert.equal(byDomain('diarylab.net').consensusAvailable, false);
      assert.equal(byDomain('diarylab.org').status, 'failed');
      if (prefix) {
        const quote = row.quotes[0];
        assert.deepEqual([quote.registrar, quote.currency, quote.registrationCost, quote.renewalCost, quote.exact],
          [id, 'CNY', 80, 90, false]);
      }
    }, prefix ? { [prefix + '_PRICE_TIER']: '1' } : {});
    const { request, body } = seen[0];
    assert.equal(request.method, 'POST');
    assert.equal(request.url, 'https://v4.' + site + '/public/domain/query');
    assert.equal(body, 'domains=diarylab&suffixs=.net%2C.com%2C.org');
    const nonce = request.headers.get('x-west-nonce')!;
    const date = request.headers.get('x-west-date')!;
    assert.match(nonce, /^[a-f0-9]{32}$/);
    assert.match(date, /^\d{10}$/);
    const hash = createHash('sha256').update(body).digest('hex');
    assert.equal(request.headers.get('x-west-content-sha256'), hash);
    const digest = createHmac('sha256', 'fixture').update(
      ['WEST4-HMAC-SHA256', 'fixture', date, nonce, 'POST', '/public/domain/query', '', hash].join('\n')
    ).digest('hex');
    assert.equal(request.headers.get('authorization'), 'WEST4-HMAC-SHA256 Credential=fixture, Signature=' + digest);
    assert.equal(seen.filter(r => r.request.url.endsWith('/query')).length, 1);
    assert.equal(seen.length, prefix ? 2 : 1);
    for (const price of seen.slice(1)) assert.equal(price.body, '');
  });
}

test('WEST4 separates one-year simulation from exact ranking and preserves premium', async () => {
  const calls: string[] = [];
  await withProvider('cnobin', async request => {
    calls.push(new URL(request.url).pathname + '?' + await request.text());
    return Response.json({ code: 200, data: request.url.endsWith('/query')
      ? { success: [{ domain: 'diarylab.com', ispremium: true }], fail: [], error: [] }
      : { strdomain: 'diarylab.com', years: 1, newPrice: 930 } });
  }, async call => {
    const { comparison } = await call('compare_domain_prices', { domain: 'diarylab.com' });
    const quote = comparison.quotes[0];
    assert.deepEqual([quote.registrar, quote.exact, quote.premium, quote.currency, quote.registrationCost],
      ['cnobin', false, true, 'CNY', 930]);
    assert.equal(comparison.cheapestQuote, null);
  }, { CNOBIN_PRICE_TIER: '1' });
  assert.deepEqual(calls, ['/public/domain/query?domains=diarylab&suffixs=.com',
    '/manager/domain/tools/priceinfo?domain=diarylab.com&years=1']);
});

test('WEST4 sends only requested combinations and suppresses application error text', async () => {
  const seen: string[] = [];
  await withProvider('bizcn', async req => {
    seen.push(await req.text());
    return Response.json(seen.length === 1 ? { code: 200, data: {
      success: [{ domain: 'diarylab.com' }, { domain: 'petallab.net' }],
      fail: [], error: [{ domain: 'petallab.com' }],
    } } : { code: 401, msg: 'untrusted text' });
  }, async call => {
    const res = await call('assess_domain_candidates', {
      query: 'diary lab', domains: ['diarylab.com', 'petallab.com', 'petallab.net'],
    });
    assert.equal(res.ranking.filter((r: any) => r.status === 'failed').length, 2);
    assert.equal(res.coverage.partial, true);
    assert.doesNotMatch(JSON.stringify(res), /untrusted text/);
  });
  assert.deepEqual(seen, ['domains=diarylab%2Cpetallab&suffixs=.com', 'domains=petallab&suffixs=.net']);
});

test('WEST4 never borrows another brand’s credentials', async () => {
  let requests = 0;
  await withProvider('bizcn', () => {
    requests++;
    return Response.json({});
  }, async call => {
    const { coverage } = await call('compare_domain_prices', { domain: 'diarylab.com' });
    assert.equal(requests, 0);
    assert.equal(coverage.issues[0].reason, 'Missing credentials');
  }, { BIZCN_ACCESS_KEY_SECRET: undefined, CNOBIN_ACCESS_KEY_SECRET: 'fixture' });
});
