// Synthetic examples follow TPP REST OpenAPI 1.0.8 and the legacy PDF §3.1.
// See docs/sources/tpp.json for snapshot links and digests.
import assert from 'node:assert/strict';
import test from 'node:test';
import { withProvider } from './helpers.js';

const domain = 'sample.com.au';
const token = () => new Response('example.fake.fixture');
const base = 'https://api.tppwholesale.com.au';
const check = (domainName: string) => Response.json([{ domainName, available: true, premiumDomain: false,
  resellerPrices: [{ tld: 'com.au', defaultCurrency: 'AUD', billingPeriod: 'Y', renewalFrequency: 2,
    wholesalePrice: 30, wholesaleSetupFee: 4, retailPrice: 60, discount: null }] }]);

test('TPP REST uses the specified token exchange and preserves catalogue evidence outside exact rankings', async () => {
  const sent: Request[] = [];
  await withProvider('tpp', req => {
    sent.push(req);
    return req.method === 'POST' ? token() : check('SAMPLE.COM.AU.');
  }, async call => {
    const { comparison: c } = await call('compare_domain_prices', { domain });
    const [s] = c.availabilitySignals;
    assert.deepEqual([s.source, s.evidence, s.available], ['tpp', 'registry', true]);
    const [q] = c.quotes;
    assert.deepEqual([q.registrar, q.currency, q.exact, q.reportedAmount, q.mandatoryFees, q.totalInitialCost],
      ['tpp', 'AUD', false, 30, 4, undefined]);
    assert.equal(c.cheapestQuote, null);
  });
  assert.deepEqual(sent.map(r => r.url), [base + '/jwt/auth/token', base + '/domains/' + domain + '/check-availability']);
  assert.deepEqual(await sent[0].json(), { apiKey: 'fixture', secretKey: 'fixture' });
  assert.equal(sent[1].headers.get('authorization'), 'Bearer example.fake.fixture');
});

test('TPP verifies a suggested name independently, ignoring brand variants and unrelated extensions', async () => {
  const posts: Request[] = [];
  await withProvider('tpp', req => {
    if (req.url.endsWith('/token')) return token();
    if (req.url.endsWith('/multisearch')) {
      posts.push(req);
      return Response.json([{ status: 'success', message: {
        suggested: [{ domainName: 'sample', tld: 'com.au' }, { domainName: 'other', tld: 'net' }],
        brands: [{ domainName: 'skip', tld: 'com.au' }],
      } }]);
    }
    const domainName = new URL(req.url).pathname.split('/')[2];
    return Response.json([{ domainName, available: false, premiumDomain: true }]);
  }, async call => {
    const { results } = await call('discover_domain_options', {
      query: 'sample', tlds: ['com.au'], maxResults: 2, includeUnavailable: true,
    });
    const names = results.filter((r: any) => r.suggestedBy.includes('tpp'));
    assert.deepEqual(names.map((r: any) => r.domain), [domain]);
    assert.equal(names[0].availabilitySignals[0].status, 'restricted');
  });
  assert.equal(posts[0].method, 'POST');
  assert.deepEqual(await posts[0].json(), { domainList: [domain] });
});

test('TPP legacy uses repeated form fields and associates reordered answers by name', async () => {
  const sent: Request[] = [];
  const domains = [domain, 'held.com', 'disabled.net', 'unlisted.org', 'missing.com'];
  await withProvider('tpp-legacy', req => {
    sent.push(req);
    return new Response(req.url.endsWith('auth.pl') ? 'OK: synthetic' : [
      'held.com: ERR: 304,private-message', 'disabled.net: OK: Minimum=-1&Maximum=2',
      'SAMPLE.COM.AU.: OK: Minimum=1&Maximum=10', 'unlisted.org: ERR: 309,unsupported',
    ].join('\r\n'));
  }, async call => {
    const output = await call('assess_domain_candidates', { query: 'sample', domains });
    const signals = domains.map(name => output.ranking.find((r: any) => r.domain === name).availabilitySignals[0]);
    assert.ok(signals.every(s => s.source === 'tpp-legacy' && s.upstream === 'tpp'));
    assert.deepEqual(signals.map(s => s.status), ['available', 'unavailable', 'restricted', 'unsupported', 'failed']);
    assert.ok(output.coverage.partial);
    assert.doesNotMatch(JSON.stringify(output), /private-message|synthetic/);
  });
  assert.deepEqual(sent.map(r => r.url), ['auth.pl', 'query.pl'].map(p => 'https://theconsole.tppwholesale.com.au/api/' + p));
  assert.ok(sent.every(r => r.method === 'POST'));
  assert.deepEqual(Object.fromEntries(new URLSearchParams(await sent[0].text())),
    { AccountNo: 'fixture', UserId: 'fixture', Password: 'fixture' });
  const body = new URLSearchParams(await sent[1].text());
  assert.deepEqual(body.getAll('Domain'), domains);
  assert.equal(body.get('SessionID'), 'synthetic');
  assert.equal(body.get('Action'), 'Availability');
});
