import assert from 'node:assert/strict';
import test from 'node:test';
import { withProvider } from './helpers.js';

// Synthetic packets based on Dreamscape API 2.1 DomainCheck, AvailabilityItem,
// GetDomainPriceList and WSDL RPC binding. See docs/providers/hosts-d1.json.
function reply(items: string, catalog = false, success = true) {
  const name = catalog ? 'GetDomainPriceListResponse' : 'DomainCheckResponse';
  const list = catalog ? 'DomainPriceList' : 'AvailabilityList';
  const response = '<APIResponse><' + list + '>' + items + '</' + list + '></APIResponse>';
  return new Response('<s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope" xmlns:d="https://soap.secureapi.com.au/API-2.1">' +
    '<s:Header><d:AuthenticateResponse><return><APIResponse><Success>' + success +
    '</Success></APIResponse></return></d:AuthenticateResponse></s:Header>' +
    '<s:Body><d:' + name + '>' + (catalog ? response : '<return>' + response + '</return>') +
    '</d:' + name + '></s:Body></s:Envelope>');
}

const premium = '<item><Item>First.COM.</Item><Available>1</Available><IsPremium>true</IsPremium>' +
  '<Price>19.40</Price><RenewPrice>27.99</RenewPrice><CurrencyCode>AUD</CurrencyCode></item>';
const catalog = '<item><Product>com.au</Product><MinimumPeriod>2</MinimumPeriod><Price>24</Price></item>';
const resale = '<item><Item>second.com.au</Item><Available>false</Available><CheckingError>Domain name is for resale.</CheckingError>' +
  '<Price>1</Price></item>';

test('Dreamscape SOAP checks preserve reordered quotes and unranked product prices', async () => {
  const requests: { body: string; url: string; type: string | null; method: string }[] = [];
  await withProvider('dreamscape', async req => {
    const body = await req.text();
    requests.push({ body, url: req.url, type: req.headers.get('Content-Type'), method: req.method });
    return body.includes('GetDomainPriceList') ? reply(catalog, true) : reply(resale + premium);
  }, async call => {
    const { ranking } = await call('assess_domain_candidates', {
      query: 'two names', domains: ['first.com', 'second.com.au'],
    });
    const first = ranking.find((r: any) => r.domain === 'first.com');
    const second = ranking.find((r: any) => r.domain === 'second.com.au');
    assert.equal(first.availabilitySignals[0].source, 'dreamscape');
    assert.equal(first.availabilitySignals[0].status, 'premium');
    assert.equal(first.consensusAvailable, null);
    assert.equal(first.cheapestQuote, null);
    assert.equal(first.quotes[0].exact, true);
    assert.equal(first.quotes[0].reportedAmount, 19.4);
    assert.equal(first.quotes[0].renewalTermCost, 27.99);
    assert.equal(first.quotes[0].currency, 'AUD');
    assert.equal(second.availability, false);
    assert.equal(second.quotes[0].registrar, 'dreamscape');
    assert.equal(second.quotes[0].reportedAmount, 24);
    assert.equal(second.quotes[0].minimumRegistrationYears, 2);
    assert.equal(second.quotes[0].currency, 'UNKNOWN');
    assert.equal(second.quotes[0].exact, false);
  }, { DREAMSCAPE_API_KEY: 'fixture&<key>' });
  assert.equal(requests.length, 2);
  for (const request of requests) {
    assert.equal(request.url, 'https://soap.secureapi.com.au/API-2.1');
    assert.equal(request.method, 'POST');
    assert.match(request.body, /<ResellerID>fixture<\/ResellerID><APIKey>fixture&amp;&lt;key&gt;<\/APIKey>/);
  }
  assert.match(requests[0].body, /<DomainNames><item>first.com<\/item><item>second.com.au<\/item><\/DomainNames>/);
  assert.match(requests[0].type!, /application\/soap\+xml.*#DomainCheck"/);
  assert.match(requests[1].type!, /#GetDomainPriceList"/);
});

test('Dreamscape distinguishes resale from registration and never treats the buy price as a listing', async () => {
  let requests = 0;
  await withProvider('dreamscape', () => { requests++; return reply(resale); }, async call => {
    const { listings } = await call('search_domain_listings', { query: 'second.com.au' });
    assert.equal(listings[0].domain, 'second.com.au');
    assert.equal(listings[0].provider, 'dreamscape');
    assert.equal(listings[0].price, undefined);
    assert.equal((await call('search_domain_listings', { query: 'unrelated keyword' })).listings.length, 0);
  });
  assert.equal(requests, 1);
});

test('Dreamscape marks priority restrictions, omissions and authentication failures safely', async () => {
  let authorized = true;
  await withProvider('dreamscape', async req => (await req.text()).includes('GetDomainPriceList')
    ? reply(catalog, true, authorized)
    : reply('<item><Item>priority.au</Item><Available>true</Available><Status>au_conflicted</Status></item>', false, authorized),
  async call => {
    const { ranking, coverage } = await call('assess_domain_candidates', {
      query: 'priority', domains: ['priority.au', 'other.net'],
    });
    assert.equal(coverage.partial, true);
    assert.equal(ranking.find((r: any) => r.domain === 'priority.au').status, 'restricted');
    assert.equal(ranking.find((r: any) => r.domain === 'other.net').status, 'failed');
    authorized = false;
    const { comparison } = await call('compare_domain_prices', { domain: 'priority.au' });
    assert.equal(comparison.status, 'failed');
    assert.equal(comparison.quotes.length, 0);
    assert.doesNotMatch(JSON.stringify(comparison), /fixture/);
  });
});
