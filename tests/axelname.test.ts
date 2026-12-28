// Synthetic REST-LITE 1.9 cases from manual pp. 3–4, 11–13 (docs/sources/axelname.json).
import assert from 'node:assert/strict';
import test from 'node:test';
import { withProvider } from './helpers.js';

test('Axelname exact lookup cannot confirm availability from WHOIS', async () => {
  const sent: Request[] = [];
  await withProvider('axelname', async req => {
    sent.push(req);
    const domain = new URLSearchParams(await req.clone().text()).get('domain');
    return Response.json({ result: 'success', code: domain === 'sample.ru' ? 'FREE' : 'EXISTS' });
  }, async call => {
    const { ranking } = await call('assess_domain_candidates', {
      query: 'sample', domains: ['Sample.RU.', 'пример.рф', 'sample.com'],
    });
    const byName = (name: string) => ranking.find((r: any) => r.domain === name).availabilitySignals[0];
    const free = byName('sample.ru');
    assert.deepEqual([free.source, free.evidence, free.status, free.available], ['axelname', 'whois', 'unknown', null]);
    assert.equal(byName('xn--e1afmkfd.xn--p1ai').status, 'registered');
    assert.equal(byName('sample.com').status, 'unsupported');
  });
  assert.equal(sent.length, 2);
  assert.ok(sent.every(req => req.url === 'https://my.axelname.ru/rest/domain_available/' && req.method === 'POST'));
  const body = new URLSearchParams(await sent[1].text());
  assert.equal(body.get('domain'), 'xn--e1afmkfd.xn--p1ai');
  assert.equal(body.get('token'), 'fixture');
});

test('Axelname expiring search maps the Cyrillic zone, removes duplicates and never treats dates as quotes', async () => {
  const sent: Request[] = [];
  await withProvider('axelname', req => {
    sent.push(req);
    return Response.json({ result: 'success', code: 'OK', pages: 5, list: [
      { domain: 'пример.рф', freedate: '08.03.2027' }, { domain: 'xn--e1afmkfd.xn--p1ai' },
      { domain: 'outside.ru' }, { domain: 'invalid' }, { domain: 'тест.рф', freedate: '31.02.2027' },
    ] });
  }, async call => {
    const { listings } = await call('search_domain_listings', { query: 'пример', tlds: ['рф'] });
    assert.equal(listings.length, 2);
    const [r] = listings;
    assert.deepEqual([r.domain, r.provider, r.upstream, r.kind, r.endsAt, r.price],
      ['xn--e1afmkfd.xn--p1ai', 'axelname', 'axelname', 'expiring (estimated release)', '2027-03-08', undefined]);
    assert.equal(listings[1].endsAt, undefined);
  });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].url, 'https://my.axelname.ru/rest/steal_search/');
  assert.deepEqual(Object.fromEntries(new URLSearchParams(await sent[0].text())),
    { search: 'пример', token: 'fixture', zone: 'rf' });
});

test('Axelname keeps diagnostics private and distinguishes an empty search from a failure', async () => {
  await withProvider('axelname', req => Response.json({ result: 'error', error_code: 'ERROR',
    error_text: req.url.endsWith('steal_search/') ? 'Nothing found' : 'private-diagnostic' }), async call => {
    const result = await call('compare_domain_prices', { domain: 'sample.ru' });
    assert.equal(result.comparison.availabilitySignals[0].status, 'failed');
    assert.doesNotMatch(JSON.stringify(result), /private-diagnostic/);
    const search = await call('search_domain_listings', { query: 'sample' });
    assert.deepEqual(search.listings, []);
    assert.equal(search.coverage.partial, false);
  });
});
