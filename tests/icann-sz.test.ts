import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { withProvider } from './helpers.js';

// Synthetic responses derived from the operation examples and schemas linked
// in docs/providers/icann-sz.json. No production replies or account data.
type Observation = { domain: string; availabilitySignals: { status: string; source: string }[] };
const find = (rows: Observation[], name: string) => rows.find(item => item.domain === name)!.availabilitySignals[0];
const domains = ['alpha.com', 'beta.com', 'missing.com'];

test('Variomedia v1 token, returned ACE name, null status and missing member', async () => {
  let request!: Request;
  await withProvider('variomedia', req => {
    request = req;
    return Response.json({ data: [
      { id: 'held.com', type: 'domain-availability', attributes: { name_ace: 'held.com', available: false } },
      { id: 'beta.com', type: 'domain-availability', attributes: { name_ace: 'beta.com', available: null } },
      { id: 'café.de', type: 'domain-availability', attributes: { name_ace: 'XN--CAF-DMA.DE', available: true } },
    ] });
  }, async call => {
    const { ranking } = await call('assess_domain_candidates', { query: 'Cafe', domains: ['café.de', ...domains.slice(1), 'held.com'] });
    assert.equal(find(ranking, 'held.com').status, 'unavailable');
    assert.equal(find(ranking, 'missing.com').status, 'failed');
    assert.equal(find(ranking, 'beta.com').status, 'failed');
    assert.equal(find(ranking, 'xn--caf-dma.de').source, 'variomedia');
    assert.equal(ranking.find((x: Observation) => x.domain === 'xn--caf-dma.de').availability, true);
  });
  assert.equal(request.url, 'https://api.variomedia.de/domain-availability/xn--caf-dma.de,beta.com,missing.com,held.com');
  assert.equal(request.headers.get('Authorization'), 'token fixture');
  assert.equal(request.headers.get('Accept'), 'application/vnd.variomedia.v1+json');
});

test('WEDOS checks per-name codes under successful batches, single response code and hourly authentication', async () => {
  const names: string[] = [];
  const headers: boolean[] = [];
  await withProvider('wedos', async req => {
    const { request } = JSON.parse(new URLSearchParams(await req.text()).get('request')!);
    names.push(request.data.name);
    const hour = IntlHour();
    const pw = createHash('sha1').update('fixture').digest('hex');
    headers.push(req.url === 'https://api.wedos.com/wapi/json' && req.method === 'POST' &&
      request.auth === createHash('sha256').update('fixture' + pw + hour).digest('hex'));
    return Response.json({ response: { command: 'domain-check', clTRID: request.clTRID, code: names.length === 1 ? 1000 : 3205,
      data: names.length === 1 ? [{ name: 'beta.com', code: 3201 }, { name: 'alpha.com', code: 1000 }] : { name: 'alpha.com' },
    } });
  }, async call => {
    const { ranking } = await call('assess_domain_candidates', { query: 'alpha', domains });
    assert.equal(find(ranking, 'alpha.com').source, 'wedos');
    assert.equal(find(ranking, 'alpha.com').status, 'available');
    assert.equal(find(ranking, 'beta.com').status, 'registered');
    assert.equal(find(ranking, 'missing.com').status, 'failed');
    const { comparison } = await call('compare_domain_prices', { domain: 'alpha.com' });
    assert.equal(comparison.status, 'reserved');
  });
  assert.deepEqual(names, [domains.join(','), 'alpha.com']);
  assert.deepEqual(headers, [true, true]);
});

function IntlHour() {
  return new Date().toLocaleTimeString('en-GB', { timeZone: 'Europe/Prague', hour: '2-digit', hourCycle: 'h23' });
}

test('WEDOS server timestamps prevent a stale success confirming availability', async () => {
  await withProvider('wedos', async req => {
    const { request } = JSON.parse(new URLSearchParams(await req.text()).get('request')!);
    return Response.json({ response: {
      command: 'domain-check', clTRID: request.clTRID, data: { name: 'alpha.com' }, code: 1000, timestamp: '1000000000',
    } });
  }, async call => {
    const { comparison } = await call('compare_domain_prices', { domain: 'alpha.com' });
    assert.equal(comparison.availabilitySignals[0].checkedAt, new Date(1_000_000_000_000).toISOString());
    assert.equal(comparison.consensusAvailable, null);
  });
});

test('Webnames.ru uses RegTimeSRS POST and preserves RUR/year as rubles, never USD', async () => {
  let request!: Request;
  await withProvider('webnames-ru', req => {
    request = req;
    return new Response('Success: beta.com is Unavailable\r\nSuccess: ALPHA.COM is Available. Price: 1200.50 RUR/year\n');
  }, async call => {
    const { ranking } = await call('assess_domain_candidates', { query: 'alpha', domains });
    assert.equal(find(ranking, 'missing.com').status, 'failed');
    assert.equal(find(ranking, 'beta.com').status, 'unavailable');
    assert.equal(find(ranking, 'alpha.com').source, 'webnames-ru');
    const alpha = ranking.find((x: Observation) => x.domain === 'alpha.com');
    assert.equal(alpha.availability, null);
    const [q] = alpha.quotes;
    assert.deepEqual([q.registrar, q.exact, q.currency, q.registrationCost], ['webnames-ru', true, 'RUB', 1200.50]);
  });
  assert.equal(request.url, 'https://www.webnames.ru:81/RegTimeSRS.pl');
  assert.equal(request.method, 'POST');
  const body = new URLSearchParams(await request.text());
  assert.equal(body.get('username'), 'fixture');
  assert.equal(body.get('password'), 'fixture');
  assert.equal(body.get('thisPage'), 'pispCheckDomain');
  assert.equal(body.get('domain_name'), 'alpha.com');
  assert.equal(body.get('domain_name2'), 'missing.com');
});

const soap = (cmd: string, result: string) => new Response(
  '<env:Envelope xmlns:env="http://schemas.xmlsoap.org/soap/envelope/"><env:Body>' +
  '<m:' + cmd + 'Response xmlns:m="urn:WholesaleSystem"><return><status>OK</status>' + result +
  '</return></m:' + cmd + 'Response></env:Body></env:Envelope>',
);

test('Synergy SOAP batch and TLD catalog distinguish a minimum-term total from annual cost', async () => {
  const sent: [string, string, string][] = [];
  await withProvider('synergy-wholesale', async req => {
    const action = req.headers.get('SOAPAction')!;
    sent.push([req.url, action, await req.text()]);
    if (action.includes('getDomainPricing')) return soap('getDomainPricing',
      '<pricing><item><tld>com</tld><minPeriod>1</minPeriod><register_1_year>14</register_1_year><renew>18</renew></item></pricing>');
    return soap('bulkCheckDomain', '<domainList><item><domain>beta.com</domain><available>0</available></item>' +
      '<item><domain>ALPHA.COM.</domain><available>1</available><premium>true</premium><costPrice>50.90</costPrice></item></domainList>');
  }, async call => {
    const { ranking } = await call('assess_domain_candidates', { query: 'alpha', domains });
    assert.equal(find(ranking, 'alpha.com').source, 'synergy-wholesale');
    assert.equal(find(ranking, 'alpha.com').status, 'premium');
    assert.equal(find(ranking, 'beta.com').status, 'unavailable');
    assert.equal(find(ranking, 'missing.com').status, 'failed');
    const quote = ranking.find((item: Observation) => item.domain === 'alpha.com').quotes[0];
    assert.equal(quote.registrationCost, undefined);
    assert.deepEqual([quote.exact, quote.currency, quote.totalInitialCost], [true, 'AUD', 50.90]);
    const estimate = ranking.find((item: Observation) => item.domain === 'beta.com').quotes[0];
    assert.deepEqual([estimate.registrar, estimate.exact, estimate.registrationCost, estimate.renewalCost],
      ['synergy-wholesale', false, 14, 18]);
  }, { SYNERGY_RESELLER_ID: 'demo&devel' });
  assert.equal(sent.length, 2);
  assert.equal(sent[0][0], 'https://api.synergywholesale.com/server.php');
  assert.equal(sent[0][1], '"urn:WholesaleSystem#bulkCheckDomain"');
  assert.match(sent[0][2], /demo&amp;devel/);
  assert.match(sent[0][2], /enc:arrayType="xsd:string\[3\]"/);
  assert.match(sent[0][2], /<apiKey[^>]*>fixture<\/apiKey>/);
  assert.equal(sent[1][1], '"urn:WholesaleSystem#getDomainPricing"');
});

test('WebNIC v2 verifies suggestions, keeps marketplace names separate and preserves local currencies', async () => {
  const requests: Request[] = [];
  await withProvider('webnic', req => {
    requests.push(req);
    const url = new URL(req.url);
    const domain = url.searchParams.get('domainName');
    const ok = (data: unknown) => Response.json({ code: '1000', data });
    if (url.pathname === '/sdm/v2/suggestion-domains') return ok([
      { domainName: 'alpha.com', isMarketplaceDomain: true, price: 352 },
      { domainName: 'beta.com', isMarketplaceDomain: false },
    ]);
    if (url.pathname === '/domain/v2/smart-query') return ok({
      resultList: [{ available: true, punyCodeDomainName: 'nova.com' }],
    });
    if (url.pathname === '/domain/v2/exts/pricing') return ok({ items: [{ productKey: 'com', productPricing: {
      price: { register: { ascii: { '1': 35 } } }, localPrice: { myr: { register: { ascii: { '1': 154 } } } },
    } }] });
    if (url.pathname === '/domain/v2/query') return ok({
      available: true, premium: domain === 'nova.com', online: true, landrush: false, punyCodeDomainName: domain,
      premiumInfo: domain === 'nova.com' ? { currency: 'MYR', registerPrice: 55, renewPrice: 58 } : undefined,
    });
    throw new Error('Unexpected request');
  }, async call => {
    const { results } = await call('discover_domain_options', { query: 'nova', tlds: ['com'], maxResults: 5, maxBaseNames: 1 });
    const nova = results.find((x: Observation) => x.domain === 'nova.com');
    assert.deepEqual(nova.suggestedBy, ['webnic']);
    assert.equal(nova.availabilitySignals[0].source, 'webnic');
    assert.equal(nova.availabilitySignals[0].status, 'premium');
    assert.equal(nova.availability, null);
    const quote = nova.quotes[0];
    assert.deepEqual([quote.exact, quote.currency, quote.reportedAmount], [true, 'MYR', 55]);
    const estimates = results.find((x: Observation) => x.domain === 'beta.com').quotes;
    assert.deepEqual(estimates.map((q: any) => [q.registrar, q.exact, q.currency, q.registrationCost]),
      [['webnic', false, 'UNKNOWN', 35], ['webnic', false, 'MYR', 154]]);
    assert.equal(results.some((x: Observation) => x.domain === 'alpha.com'), false);
    const { listings } = await call('search_domain_listings', { query: 'nova' });
    assert.equal(listings.length, 1);
    assert.deepEqual([listings[0].provider, listings[0].domain, listings[0].price, listings[0].currency],
      ['webnic', 'alpha.com', 352, 'UNKNOWN']);
  });
  assert.ok(requests.every(req => req.headers.get('Authorization') === 'Bearer fixture'));
  assert.ok(requests.some(req => req.url === 'https://api.webnic.cc/domain/v2/smart-query?domainName=nova.com&sortBy=com'));
  assert.ok(requests.some(req => req.url === 'https://api.webnic.cc/domain/v2/query?domainName=beta.com'));
  const priceRequest = requests.find(req => req.url.endsWith('exts/pricing'))!;
  assert.deepEqual((await priceRequest.json()).filters, [{ field: 'productKey', value: 'com' }]);
});

test('Volcengine CheckFee signs fixed action, differentiates naming review, premium and resale', async () => {
  const requests: Request[] = [];
  await withProvider('volcengine', req => {
    requests.push(req);
    const name = new URL(req.url).searchParams.get('domain');
    return Response.json({
      ResponseMetadata: { Action: 'CheckFee', Version: '2022-12-12' },
      Result: { domain: name, status: '1', price_type: name === 'missing.com' ? '2' : '1',
        is_limit_domain: name === 'beta.com', new_price: '135', renew_price: '150' },
    });
  }, async call => {
    const { ranking } = await call('assess_domain_candidates', { query: 'alpha', domains });
    assert.equal(find(ranking, 'alpha.com').source, 'volcengine');
    assert.equal(find(ranking, 'alpha.com').status, 'premium');
    assert.equal(find(ranking, 'beta.com').status, 'restricted');
    assert.equal(find(ranking, 'missing.com').status, 'unavailable');
    const q = ranking.find((x: Observation) => x.domain === 'alpha.com').quotes[0];
    assert.deepEqual([q.registrar, q.exact, q.currency, q.registrationCost, q.renewalCost], ['volcengine', true, 'CNY', 135, 150]);
    const { listings } = await call('search_domain_listings', { query: 'missing.com' });
    assert.equal(listings[0].provider, 'volcengine');
    assert.equal(listings[0].kind, 'fixed-price');
    assert.equal(listings[0].price, undefined);
  });
  assert.equal(requests.length, 4);
  assert.ok(requests.some(req => req.url === 'https://domain-openapi.volcengineapi.com/?Action=CheckFee&Version=2022-12-12&domain=alpha.com'));
  assert.match(requests[0].headers.get('authorization')!,
    /^HMAC-SHA256 Credential=fixture\/\d{8}\/cn-beijing\/domain_openapi\/request, SignedHeaders=host;x-date, Signature=[a-f0-9]{64}$/);
});

test('XServer passes A-label, preserves campaign yen and uses reference prices only as TLD estimates', async () => {
  const requests: Request[] = [];
  await withProvider('xserver', req => {
    requests.push(req);
    const { pathname, searchParams } = new URL(req.url);
    const domain_name = searchParams.get('domain_name');
    const prices = { register: 900, renew: 1500, transfer: null, currency: 'JPY', campaign_applied: true };
    if (pathname.endsWith('/pricing')) return Response.json({ prices: [{ ...prices, register: 1200, tld: 'com' }] });
    return Response.json({ domain_name, prices, available: domain_name !== 'beta.com',
      reason: domain_name === 'beta.com' ? 'registered' : null, premium: false });
  }, async call => {
    const { ranking } = await call('assess_domain_candidates', { query: 'cafe', domains: ['café.com', 'beta.com'] });
    assert.equal(find(ranking, 'xn--caf-dma.com').source, 'xserver');
    assert.equal(find(ranking, 'beta.com').status, 'registered');
    const q = ranking.find((x: Observation) => x.domain === 'xn--caf-dma.com').quotes[0];
    assert.deepEqual([q.registrar, q.exact, q.registrationCost, q.renewalCost, q.transferCost, q.currency],
      ['xserver', true, 900, 1500, undefined, 'JPY']);
    assert.match(q.promotion, /campaign/);
    const e = ranking.find((x: Observation) => x.domain === 'beta.com').quotes[0];
    assert.deepEqual([e.registrar, e.exact, e.registrationCost], ['xserver', false, 1200]);
  });
  assert.ok(requests.every(req => req.headers.get('Authorization') === 'Bearer fixture'));
  assert.ok(requests.some(req => req.url === 'https://api.xserver.ne.jp/v1/domain/check?domain_name=xn--caf-dma.com'));
  assert.ok(requests.some(req => req.url === 'https://api.xserver.ne.jp/v1/domain/pricing?tld=com'));
});

test('Hosting Ukraine SDK result stays inconclusive and no token goes to the public price file', async () => {
  const requests: Request[] = [];
  await withProvider('hosting-ukraine', req => {
    requests.push(req);
    if (req.method === 'POST') return Response.json({ result: true, response: {} });
    return Response.json({ com: {
      UAH: { registration: 1200, registration_promo: 1000, transfer: 100, renew: 1300 },
      EUR: { registration: 25, transfer: 3, renew: 26 },
    } });
  }, async call => {
    const { comparison: c } = await call('compare_domain_prices', { domain: 'alpha.com' });
    assert.equal(c.availabilitySignals[0].source, 'hosting-ukraine');
    assert.equal(c.availabilitySignals[0].status, 'available');
    assert.equal(c.consensusAvailable, null);
    assert.deepEqual(c.quotes.map((q: any) => [q.registrar, q.exact, q.currency, q.reportedAmount, q.registrationCost]),
      [['hosting-ukraine', false, 'UAH', 1000, undefined], ['hosting-ukraine', false, 'EUR', 25, undefined]]);
  });
  assert.equal(requests[0].url, 'https://adm.tools/action/domain/check/');
  assert.equal(requests[0].headers.get('Authorization'), 'Bearer fixture');
  assert.equal(await requests[0].text(), 'domain=alpha.com');
  assert.equal(requests[1].url, 'https://www.ukraine.com.ua/action/domain/prices/');
  assert.equal(requests[1].headers.get('Authorization'), null);
});

test('SpaceLama strips unsupported IDNs from batches and preserves first-year account currency', async () => {
  const requests: Request[] = [];
  await withProvider('spacelama', req => {
    requests.push(req);
    return Response.json({ success: true, results: [
      { domain: 'beta.com', available: false, premium: false, tld: 'com', pricing: null },
      { domain: 'alpha.com', available: true, premium: true, tld: 'com', pricing: {
        currency: 'EUR', register: { '1': '32.99', '2': '60.99' }, renew: { '1': '40.99' },
      } },
    ] });
  }, async call => {
    const { ranking } = await call('assess_domain_candidates', { query: 'alpha', domains: [...domains, 'café.com'] });
    assert.equal(find(ranking, 'xn--caf-dma.com').status, 'unsupported');
    assert.equal(find(ranking, 'missing.com').status, 'failed');
    assert.equal(find(ranking, 'beta.com').status, 'unavailable');
    assert.equal(find(ranking, 'alpha.com').status, 'premium');
    assert.equal(find(ranking, 'alpha.com').source, 'spacelama');
    const q = ranking.find((r: Observation) => r.domain === 'alpha.com').quotes[0];
    assert.deepEqual([q.registrar, q.exact, q.currency, q.registrationCost, q.renewalCost],
      ['spacelama', true, 'EUR', 32.99, 40.99]);
  });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, 'https://spacelama.com/modules/addons/public_api/api/index.php?path=/domains/bulk_check');
  assert.equal(requests[0].method, 'POST');
  assert.equal(requests[0].headers.get('Authorization'), 'Bearer fixture');
  assert.deepEqual(await requests[0].json(), { domains });
});
