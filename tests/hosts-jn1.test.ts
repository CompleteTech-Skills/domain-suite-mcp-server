import assert from 'node:assert/strict';
import test from 'node:test';
import { withProvider } from './helpers.js';

// Synthetic fields from WHC public-api.json 1.0.0, Mxin's /api/v1/domain/check
// reference and Knipp DRS Payload Specification 2.0. See docs/sources/hosts-jn1.json.
const whc = 'https://napi.whc.ca/public';
const authorize = () => Response.json({ token_type: 'Bearer', token: 'mock-authorization' });
const whcEnv = { WHC_CLIENT_ID: '41' };
const domain = 'signal-demo.com';

test('WHC authenticates privately and retains premium amounts without inventing ISO currency', async () => {
  const requests: Request[] = [];
  await withProvider('whc', req => {
    requests.push(req);
    return req.method === 'POST' ? authorize() : Response.json({ result: {
      domainName: 'SIGNAL-DEMO.COM.', status: 'available', purchasable: true, purchaseType: 'registration',
      premium: true, purchasePrice: 32.5, renewalPrice: 21.25, currency: 7,
    } });
  }, async call => {
    const { comparison } = await call('compare_domain_prices', { domain });
    assert.equal(comparison.availabilitySignals[0].source, 'whc');
    assert.equal(comparison.status, 'premium');
    const quote = comparison.quotes[0];
    assert.equal(quote.exact, true);
    assert.equal(quote.registrar, 'whc');
    assert.equal(quote.currency, 'UNKNOWN');
    assert.match(quote.note, /currency ID 7/);
    assert.equal(quote.totalInitialCost, 32.5);
    assert.equal(quote.renewalCost, 21.25);
    assert.equal(comparison.cheapestQuote, null);
    assert.doesNotMatch(JSON.stringify(comparison), /mock-authorization|fixture/);
  }, whcEnv);
  assert.deepEqual(requests.map(req => req.url), [whc + '/authorize', whc + '/domains/41/check-availability?domain=' + domain]);
  assert.deepEqual(await requests[0].json(), { client_id: 41, client_api_key: 'fixture' });
  assert.equal(requests[1].headers.get('authorization'), 'Bearer mock-authorization');
});

test('WHC returns an unranked estimate only when a single requested name lacks a price', async () => {
  const calls: string[] = [];
  await withProvider('whc', req => {
    calls.push(req.url);
    if (req.method === 'POST') return authorize();
    if (req.url.includes('/pricing/')) return Response.json({
      tld: '.com', currency_id: 2, pricing: { register: 20, renew: 24, transfer: 26 },
    });
    return Response.json({ result: { domainName: domain, status: 'unknown', purchasable: false } });
  }, async call => {
    const { comparison } = await call('compare_domain_prices', { domain });
    const price = comparison.quotes[0];
    assert.equal(price.registrar, 'whc');
    assert.equal(price.exact, false);
    assert.equal(price.transferCost, 26);
    assert.equal(price.registrationCost, 20);
    assert.equal(comparison.consensusAvailable, null);
    assert.equal(comparison.cheapestQuote, null);
    await call('assess_domain_candidates', { query: 'signal', domains: [domain, 'second.ca'] });
  }, whcEnv);
  assert.equal(calls.length, 4);
  assert.equal(calls.at(-1), whc + '/pricing/41/com');
});

test('WHC limits brief sharing and skips generated availability and price harvesting', async () => {
  const calls: string[] = [];
  await withProvider('whc', req => {
    calls.push(req.url);
    return req.method === 'POST' ? authorize() : Response.json({ results: [
      { domainName: 'first.ca' }, { domainName: 'second.com', premium: false, status: 'available' },
    ] });
  }, async call => {
    const args = { query: 'signal', tlds: ['com'], maxResults: 2, maxBaseNames: 1 };
    await call('discover_domain_options', { ...args, shareBrief: false });
    const { results } = await call('discover_domain_options', args);
    const row = results.find((r: any) => r.domain === 'second.com');
    assert.deepEqual(row.suggestedBy, ['whc']);
    assert.equal(row.availability, null);
    assert.deepEqual(row.quotes, []);
  }, whcEnv);
  assert.deepEqual(calls, [whc + '/authorize', whc + '/domains/41/suggestions?domain=signal&max-results=2']);
});

test('WHC suppresses unsupported premium inferences and unauthorized access', async () => {
  await withProvider('whc', req => req.method === 'POST' ? authorize() : Response.json({ result: {
    domainName: domain, status: 'available', purchasable: true, premium: null, currency: 3,
    purchaseType: 'registration', purchasePrice: 18,
  } }), async call => {
    const { comparison } = await call('compare_domain_prices', { domain });
    assert.equal(comparison.quotes[0].exact, false);
    assert.equal(comparison.quotes[0].premium, undefined);
    assert.equal(comparison.consensusAvailable, true);
  }, whcEnv);
  let calls = 0;
  await withProvider('whc', () => {
    calls++;
    return authorize();
  }, async call => {
    const { coverage } = await call('compare_domain_prices', { domain });
    assert.equal(coverage.partial, true);
  }, { ...whcEnv, WHC_API_KEY: undefined });
  assert.equal(calls, 0);
});

test('Mxin is a registrar hint only, validates echoes and suppresses undocumented offer details', async () => {
  const calls: Request[] = [];
  const offer = { synthetic: 'private-price' };
  const responses = [
    { domain, best: offer, offers: [offer] }, { domain, best: null, offers: [] },
    { domain: 'wrong.com', best: offer, offers: [offer] }, { domain, best: 'bad', offers: [] },
  ];
  await withProvider('mxin', req => {
    calls.push(req);
    return Response.json({ code: 0, data: { tencent: [], aliyun: [], ...responses.shift() } });
  }, async call => {
    for (const expected of ['available', 'unknown', 'failed', 'failed']) {
      const { comparison } = await call('compare_domain_prices', { domain });
      const signal = comparison.availabilitySignals[0];
      assert.equal(signal.source, 'mxin');
      assert.equal(signal.evidence, 'registrar');
      assert.equal(signal.status, expected);
      assert.equal(comparison.consensusAvailable, null);
      assert.deepEqual(comparison.quotes, []);
      assert.doesNotMatch(JSON.stringify(comparison), /private-price/);
    }
  });
  assert.equal(calls.length, 4);
  assert.equal(calls[0].url, 'https://api.mxin.me/api/v1/domain/check?domain=' + domain);
  assert.equal(calls[0].headers.has('authorization'), false);
});

const knippEnv = { KNIPP_CUSTOMER_ID: '42', KNIPP_PERSON_ID: '23', KNIPP_IDN_LANGUAGE: 'de' };
function packet(request: string, lines: string[]) {
  const transaction = request.match(/^transaction\.id: [a-z\d-]+/m)?.[0];
  return new Response(['response.type: domain.check', 'payload.version: 2.0', 'result.code: 10000',
    transaction, ...lines].join('\r\n'));
}

test('Knipp DRS matches names in an incomplete reordered batch and sums itemized charges', async () => {
  const calls: URLSearchParams[] = [];
  let url: string | undefined;
  await withProvider('knipp', async req => {
    url = req.url;
    const form = new URLSearchParams(await req.text());
    calls.push(form);
    return packet(form.get('request')!, [
      'domain.1.name: OTHER.COM.', 'domain.1.available: false', 'domain.1.reason: private-text',
      'domain.2.name: bücher.com', 'domain.2.available: true',
      'domain.2.create.price.1.currency: EUR', 'domain.2.create.price.1.amount: 9.99',
      'domain.2.create.price.2.currency: EUR', 'domain.2.create.price.2.amount: 0.1',
      'domain.2.renew.price.1.currency: EUR', 'domain.2.renew.price.1.amount: 12.50',
      'domain.2.create.price.standard: false',
    ]);
  }, async call => {
    const { ranking, coverage } = await call('assess_domain_candidates', { query: 'books',
      domains: ['bücher.com', 'other.com', 'omitted.com'] });
    const lookup = (name: string) => ranking.find((r: any) => r.domain === name);
    assert.equal(coverage.partial, true);
    assert.equal(lookup('other.com').availability, false);
    assert.equal(lookup('omitted.com').status, 'failed');
    const book = lookup('xn--bcher-kva.com');
    assert.equal(book.availabilitySignals[0].source, 'knipp');
    assert.equal(book.availability, true);
    assert.equal(book.cheapestQuote.totalInitialCost, 10.09);
    assert.equal(book.cheapestQuote.currency, 'EUR');
    assert.equal(book.cheapestQuote.renewalCost, 12.5);
    assert.equal(book.cheapestQuote.premium, undefined);
    assert.doesNotMatch(JSON.stringify(ranking), /private-text/);
  }, knippEnv);
  assert.equal(url, 'https://drs-api.knipp.de/request');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].get('customer-id'), '42');
  assert.equal(calls[0].get('atp'), 'fixture');
  const body = calls[0].get('request')!;
  assert.match(body, /request.type: domain.check\r\npayload.version: 2.0/);
  assert.match(body, /request.feedback: false/);
  assert.match(body, /registry.id: \.com/);
  assert.match(body, /domain.1.name: xn--bcher-kva.com\r\ndomain.1.name.language: de/);
  assert.match(body, /domain.3.name: omitted.com/);
});

test('Knipp separates registries, checks transaction IDs and suppresses inconsistent currency sums', async () => {
  const registries: string[] = [];
  await withProvider('knipp', async req => {
    const body = new URLSearchParams(await req.text()).get('request')!;
    const tld = body.match(/^registry.id: \.(.+)$/m)![1];
    registries.push(tld);
    if (tld === 'de') return packet('transaction.id: stale', ['domain.1.name: other.de', 'domain.1.available: true']);
    return packet(body, ['domain.1.name: other.com', 'domain.1.available: true',
      'domain.1.create.price.1.currency: USD', 'domain.1.create.price.1.amount: 20',
      'domain.1.create.price.2.currency: EUR', 'domain.1.create.price.2.amount: 3']);
  }, async call => {
    const { ranking } = await call('assess_domain_candidates', { query: 'other', domains: ['other.de', 'other.com'] });
    assert.equal(ranking.find((r: any) => r.domain === 'other.de').status, 'failed');
    assert.deepEqual(ranking.find((r: any) => r.domain === 'other.com').quotes, []);
  }, knippEnv);
  assert.deepEqual(registries, ['de', 'com']);
});

test('Each adapter honors disabled selection, Retry-After and sanitized errors', async () => {
  for (const [id, env] of [['whc', whcEnv], ['knipp', knippEnv], ['mxin', {}]] as const) {
    let calls = 0;
    const denied = () => {
      calls++;
      return new Response('private-upstream-text', { status: 429, headers: { 'Retry-After': '45' } });
    };
    await withProvider(id, denied, async call => {
      const { coverage } = await call('compare_domain_prices', { domain });
      assert.equal(coverage.partial, true);
      assert.equal(calls, 0);
    }, { ...env, DOMAIN_PROVIDERS: '' });
    await withProvider(id, denied, async call => {
      const { comparison, coverage } = await call('compare_domain_prices', { domain });
      assert.equal(comparison.status, 'failed');
      assert.equal(coverage.issues[0].retryAfter, 45);
      assert.doesNotMatch(JSON.stringify(coverage), /private-upstream-text|signal-demo|fixture/);
      await call('compare_domain_prices', { domain });
      assert.equal(calls, 1);
    }, env);
  }
});
