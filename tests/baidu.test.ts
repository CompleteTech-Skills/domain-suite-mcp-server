import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import test from 'node:test';
import { withProvider } from './helpers.js';

// Synthetic BCD v1 responses from the Chinese field tables and examples
// linked in docs/providers/baidu.json. Keys are generated only in memory.
function lookup(domainName: string, status: string) {
  return Response.json({ domainBasicInfoList: [{ domainName, status }] });
}

test('BCD v1 signs both reads and preserves matching exact first-year yuan prices', async () => {
  const requests: Request[] = [];
  const key = randomUUID();
  const secret = randomUUID();
  await withProvider('baidu-bcd', req => {
    requests.push(req);
    return req.url.includes('/search?') ? lookup('SAMPLE.COM.', 'UNREGISTERED') :
      Response.json({ domainName: 'sample.com', price: '32.50', originPrice: '68',
        rechargePrice: '72.99', transferInPrice: '43.00' });
  }, async call => {
    const { comparison: value } = await call('compare_domain_prices', { domain: 'sample.com' });
    assert.equal(value.consensusAvailable, null);
    assert.equal(value.availabilitySignals[0].source, 'baidu-bcd');
    assert.equal(value.availabilitySignals[0].evidence, 'registrar');
    assert.equal(value.cheapestQuote, null);
    const q = value.quotes[0];
    assert.equal(q.registrar, 'baidu-bcd');
    assert.equal(q.exact, true);
    assert.equal(q.currency, 'CNY');
    assert.deepEqual([q.registrationCost, q.renewalCost, q.transferCost], [32.5, 72.99, 43]);
    assert.equal(q.minimumRegistrationYears, undefined);
    assert.equal(q.totalInitialCost, undefined);
    assert.match(q.promotion, /CNY 68/);
    assert.ok(!JSON.stringify(value).includes(key) && !JSON.stringify(value).includes(secret));
  }, { BAIDU_ACCESS_KEY_ID: key, BAIDU_SECRET_ACCESS_KEY: secret });
  assert.deepEqual(requests.map(r => r.url), ['search', 'price'].map(op =>
    'https://bcd.baidubce.com/v1/domain/' + op + '?domain=sample.com'));
  for (const req of requests) {
    assert.equal(req.method, 'GET');
    assert.equal(req.redirect, 'error');
    const url = new URL(req.url);
    const date = req.headers.get('x-bce-date')!;
    assert.match(date, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
    const prefix = 'bce-auth-v1/' + key + '/' + date + '/300';
    const canonical = ['GET', url.pathname, url.search.slice(1), 'host:bcd.baidubce.com',
      'x-bce-date:' + date.replaceAll(':', '%3A')].join('\n');
    const signingKey = createHmac('sha256', secret).update(prefix).digest('hex');
    const signature = createHmac('sha256', signingKey).update(canonical).digest('hex');
    assert.ok(req.headers.get('authorization') === prefix + '/host;x-bce-date/' + signature);
  }
});

test('BCD isolates mismatches, unsupported names and invalid evidence and never returns provider errors', async () => {
  const labels = new Set<string>();
  await withProvider('baidu-bcd', req => {
    const domain = new URL(req.url).searchParams.get('domain')!;
    labels.add(domain);
    if (domain === '123.cn') return lookup(domain, 'RESERVED');
    if (domain === 'mismatch.cn') return lookup('different.cn', 'REGISTERED');
    if (domain === 'malformed.cn') return lookup(domain, 'private-upstream-text');
    if (domain === 'unknown.cn') return lookup(domain, 'UNKNOWN');
    if (domain === 'unpriced.cn') return req.url.includes('/price?') ?
      Response.json({ domain: 'wrong.cn', price: '10' }) : lookup(domain, 'UNREGISTERED');
    return lookup('中国.cn', 'REGISTERED');
  }, async call => {
    const { ranking, coverage } = await call('assess_domain_candidates', {
      domains: ['中国.cn', '123.cn', 'mismatch.cn', 'malformed.cn', 'unknown.cn', 'unpriced.cn',
        'café.cn', 'sample.ai', 'a'.repeat(62) + '.cn'], query: 'sample',
    });
    const row = (d: string) => ranking.find((r: any) => r.domain === d);
    assert.equal(row('xn--fiqs8s.cn').status, 'registered');
    assert.equal(row('123.cn').status, 'reserved');
    assert.equal(row('mismatch.cn').status, 'failed');
    assert.equal(row('malformed.cn').status, 'failed');
    assert.equal(row('unknown.cn').status, 'unknown');
    assert.equal(row('unpriced.cn').quotes.length, 0);
    assert.equal(row('xn--caf-dma.cn').status, 'unsupported');
    assert.equal(row('sample.ai').status, 'unsupported');
    assert.equal(coverage.partial, true);
    assert.doesNotMatch(JSON.stringify({ coverage, ranking }), /private-upstream-text/);
  });
  assert.deepEqual(labels, new Set(['xn--fiqs8s.cn', '123.cn', 'mismatch.cn', 'malformed.cn', 'unknown.cn', 'unpriced.cn']));
});
