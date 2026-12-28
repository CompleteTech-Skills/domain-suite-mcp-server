// Synthetic responses transcribed from the schemas linked by provider in
// docs/providers/cloud.json. No captured searches, credentials or orders.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { XMLBuilder, XMLParser } from 'fast-xml-parser';
import { withProvider } from './helpers.js';

const discover = { query: 'sample', maxBaseNames: 3, maxResults: 5, tlds: ['com'], includeUnavailable: true };
const sample = 'sample.com';

test('Vercel public bulk search matches names, preserves term costs and uses separate catalog estimates', async () => {
  const sent: Request[] = [];
  await withProvider('vercel', async req => {
    sent.push(req);
    if (req.method === 'GET') return Response.json({ years: 1, purchasePrice: '11.90', renewalPrice: 14, transferPrice: 12 });
    return Response.json({ results: [
      { domain: 'other.ai', available: true, years: 2, price: 160, renewalPrice: 175, premium: true },
      { domain: 'SAMPLE.COM.', available: true, years: 1, price: 10, renewalPrice: 11, premium: false },
      { domain: 'uncertain.com', available: false },
      { domain: 'malformed.com', available: 'true' },
    ] });
  }, async call => {
    const domains = [sample, 'other.ai', 'uncertain.com', 'malformed.com', 'missing.com'];
    const { ranking, coverage } = await call('assess_domain_candidates', { domains, query: 'sample' });
    const get = (name: string) => ranking.find((row: any) => row.domain === name);
    assert.equal(get(sample).availability, true);
    assert.equal(get(sample).cheapestQuote.registrar, 'vercel');
    assert.equal(get(sample).cheapestQuote.registrationCost, 10);
    assert.equal(get('other.ai').cheapestQuote.minimumRegistrationYears, 2);
    assert.equal(get('other.ai').cheapestQuote.totalInitialCost, 160);
    assert.equal(get('other.ai').cheapestQuote.renewalTermCost, 175);
    assert.equal(get('other.ai').cheapestQuote.registrationCost, undefined);
    assert.equal(get('other.ai').availabilitySignals[0].status, 'premium');
    assert.equal(get('uncertain.com').availability, null);
    const estimate = get('uncertain.com').quotes[0];
    assert.equal(estimate.registrar, 'vercel');
    assert.equal(estimate.exact, false);
    assert.equal(estimate.registrationCost, 11.9);
    assert.equal(estimate.transferCost, 12);
    for (const name of ['malformed.com', 'missing.com']) {
      assert.equal(get(name).availabilitySignals[0].status, 'failed');
      assert.equal(get(name).availabilitySignals[0].source, 'vercel');
    }
    assert.equal(coverage.partial, true);
    const posts = sent.filter(req => req.method === 'POST');
    assert.equal(posts.length, 1);
    assert.equal(posts[0].url, 'https://api.vercel.com/v1/registrar/domains/search');
    assert.deepEqual(await posts[0].json(), { domains });
    assert.ok(sent.some(req => req.url === 'https://api.vercel.com/v1/registrar/tlds/com/price'));
    assert.ok(sent.every(req => !req.headers.has('authorization')));
  });
});

test('Route 53 SDK sends scoped signed reads and verifies each suggested name', async () => {
  const sent: { action: string; body: any; signed: boolean }[] = [];
  await withProvider('route53', async req => {
    const action = req.headers.get('x-amz-target')?.split('.').at(-1) ?? '';
    const body = await req.json();
    const signed = req.url === 'https://route53domains.us-east-1.amazonaws.com/' && req.method === 'POST'
      && /^AWS4-HMAC-SHA256 .*\/us-east-1\/route53domains\/aws4_request/.test(req.headers.get('authorization') ?? '');
    sent.push({ action, body, signed });
    const standard = { Currency: 'USD', Price: 12, PriceType: 'STANDARD' };
    const premium = { Currency: 'USD', Price: 60, PriceType: 'REGISTRY_PREMIUM' };
    switch (action) {
      case 'GetDomainSuggestions':
        return Response.json({ SuggestionsList: [{ DomainName: 'sampleplus.com' }, { DomainName: 'wrong.org' }] });
      case 'CheckDomainAvailability':
        if (body.DomainName === sample) return Response.json({ Availability: 'AVAILABLE', Price: premium });
        if (body.DomainName === 'sampleplus.com') return Response.json({ Availability: 'UNAVAILABLE_RESTRICTED' });
        return Response.json({ Availability: 'PENDING' });
      case 'GetDomainPrices':
        return Response.json({ DomainPrice: {
          Name: sample, RegistrationPrice: premium, RenewalPrice: standard, TransferPrice: { Currency: 'EUR', Price: 9 },
        } });
      case 'ListPrices': return Response.json({ Prices: [{ Name: 'com', RegistrationPrice: standard }] });
      default: return new Response(null, { status: 403 });
    }
  }, async call => {
    const { results } = await call('discover_domain_options', discover);
    const suggestion = results.find((row: any) => row.domain === 'sampleplus.com');
    assert.deepEqual(suggestion.suggestedBy, ['route53']);
    assert.equal(suggestion.availabilitySignals[0].status, 'restricted');
    assert.equal(suggestion.availability, false);
    assert.equal(suggestion.quotes[0].exact, false);
    assert.equal(suggestion.quotes[0].registrar, 'route53');
    assert.equal(suggestion.quotes[0].registrationCost, 12);
    const exact = results.find((row: any) => row.domain === sample).quotes[0];
    assert.equal(exact.registrar, 'route53');
    assert.equal(exact.exact, true);
    assert.equal(exact.registrationCost, 60);
    assert.equal(exact.renewalCost, 12);
    assert.equal(exact.transferCost, undefined);
    assert.equal(exact.premium, true);
    assert.ok(sent.every(req => req.signed && req.body.DomainName !== 'wrong.org'));
    const seed = sent.find(req => req.action === 'GetDomainSuggestions')!.body;
    assert.equal(seed.DomainName, sample);
    assert.equal(seed.OnlyAvailable, false);
    assert.ok(seed.SuggestionCount > 0 && seed.SuggestionCount <= 50);
    assert.ok(sent.some(req => req.action === 'ListPrices' && req.body.Tld === 'com'));
  });
});

test('Gandi v5 uses matching create status and a single applicable price after tax', async () => {
  const requests: Request[] = [];
  await withProvider('gandi', async req => {
    requests.push(req);
    const unit = { min_duration: 1, max_duration: 1, duration_unit: 'y', price_after_taxes: 11.5 };
    const name = new URL(req.url).searchParams.get('name');
    return Response.json({ currency: 'EUR', products: [
      { name, process: 'transfer', status: 'unavailable', prices: [unit] },
      { name, process: 'create', status: 'available', prices: name === sample ? [
        { ...unit, min_duration: 3, max_duration: 10, price_after_taxes: 1 },
        { ...unit, price_after_taxes: 8, discount: true, normal_price_after_taxes: 12 },
      ] : [{ ...unit, type: 'premium' }, { ...unit, type: 'premium', price_after_taxes: 100 }] },
    ] });
  }, async call => {
    const { comparison } = await call('compare_domain_prices', { domain: sample });
    assert.equal(comparison.consensusAvailable, true);
    assert.equal(comparison.availabilitySignals[0].source, 'gandi');
    const quote = comparison.cheapestQuote;
    assert.equal(quote.currency, 'EUR');
    assert.equal(quote.registrationCost, 8);
    assert.equal(quote.transferCost, 11.5);
    assert.match(quote.promotion, /12 EUR/);
    const second = await call('compare_domain_prices', { domain: 'ambiguous.com' });
    assert.equal(second.comparison.availabilitySignals[0].status, 'premium');
    assert.equal(second.comparison.cheapestQuote, null);
    assert.equal(requests[0].url, 'https://api.gandi.net/v5/domain/check?name=sample.com&processes=create&processes=transfer');
    assert.ok(requests.every(r => r.headers.get('authorization') === `Bearer ${process.env.GANDI_TOKEN}`));
  });
});

// Gandi domain.price.list returns an array of XML-RPC structs. Generate real
// wire types for the documented fields instead of passing parsed objects.
function xmlValue(data: any): object {
  if (Array.isArray(data)) return { array: { data: { value: data.map(xmlValue) } } };
  if (typeof data === 'object') {
    return { struct: { member: Object.entries(data).map(([name, item]) => ({ name, value: xmlValue(item) })) } };
  }
  if (typeof data === 'number') return { [Number.isInteger(data) ? 'int' : 'double']: data };
  return { string: data };
}

test('Gandi XML-RPC bulk handles out-of-order records and pending results', async () => {
  const sent: string[][] = [];
  const authorized: boolean[] = [];
  await withProvider('gandi-rpc', async req => {
    const { methodCall } = new XMLParser().parse(await req.text());
    const [key, options] = methodCall.params.param;
    const members = options.value.struct.member;
    const names = [members[0].value.array.data.value].flat().map(row => row.string);
    authorized.push(req.url === 'https://rpc.gandi.net/xmlrpc/' && methodCall.methodName === 'domain.price.list' &&
      key.value.string === process.env.GANDI_RPC_KEY && members[0].name === 'tlds');
    sent.push([...names]);
    const price = (name: string, value: number) => ({
      action: { name }, unit_price: [{ currency: 'EUR', price: value, min_duration: 1, duration_unit: 'y' }],
    });
    const rows = names.reverse().map(extension => ({
      extension, available: extension === sample ? 'available' : names.length > 1 ? 'pending' : 'unavailable',
      prices: [price('renew', 18), price('create', 14.5)],
    }));
    return new Response(new XMLBuilder().build({ methodResponse: { params: { param: { value: xmlValue(rows) } } } }));
  }, async call => {
    const { ranking } = await call('assess_domain_candidates', { query: 'sample', domains: [sample, 'other.com'] });
    const exact = ranking.find((row: any) => row.domain === sample);
    const unavailable = ranking.find((row: any) => row.domain === 'other.com');
    assert.equal(exact.availabilitySignals[0].source, 'gandi-rpc');
    assert.equal(exact.availabilitySignals[0].upstream, 'gandi');
    assert.equal(exact.cheapestQuote.registrationCost, 14.5);
    assert.equal(exact.cheapestQuote.renewalCost, 18);
    assert.equal(unavailable.availability, false);
    assert.equal(unavailable.quotes[0].exact, false);
    assert.equal(unavailable.quotes[0].registrar, 'gandi-rpc');
    assert.equal(unavailable.quotes[0].currency, 'EUR');
    assert.ok(authorized.every(Boolean));
    assert.deepEqual(sent, [[sample, 'other.com'], ['other.com'], ['com']]);
  });
});

test('Google Cloud uses exact parameters instead of approximate search availability and preserves nanos', async () => {
  const sent: Request[] = [];
  await withProvider('google-cloud', async req => {
    sent.push(req);
    const url = new URL(req.url);
    const domainName = url.searchParams.get('domainName');
    if (url.pathname.endsWith(':searchDomains')) {
      return Response.json({ registerParameters: [{ domainName: 'sampleplus.com', availability: 'AVAILABLE' }] });
    }
    return Response.json({ registerParameters: {
      domainName, availability: domainName === sample ? 'AVAILABLE' : 'UNAVAILABLE',
      yearlyPrice: { units: '14', nanos: 250000000, currencyCode: 'CAD' },
    } });
  }, async call => {
    const { results } = await call('discover_domain_options', discover);
    const suggestion = results.find((row: any) => row.domain === 'sampleplus.com');
    assert.deepEqual(suggestion.suggestedBy, ['google-cloud']);
    assert.equal(suggestion.availability, false);
    const candidate = results.find((row: any) => row.domain === sample);
    assert.equal(candidate.availabilitySignals[0].upstream, 'squarespace');
    assert.equal(candidate.quotes[0].registrar, 'google-cloud');
    assert.equal(candidate.quotes[0].currency, 'CAD');
    assert.equal(candidate.quotes[0].registrationCost, 14.25);
    assert.equal(candidate.quotes[0].renewalCost, 14.25);
    assert.ok(sent.every(req => req.headers.get('authorization') === `Bearer ${process.env.GOOGLE_CLOUD_DOMAINS_TOKEN}`));
    const base = `https://domains.googleapis.com/v1/projects/${process.env.GOOGLE_CLOUD_PROJECT}/locations/global/registrations:`;
    assert.ok(sent.some(req => req.url === base + 'searchDomains?query=sample'));
    assert.ok(sent.some(req => req.url === base + 'retrieveRegisterParameters?domainName=sampleplus.com'));
  });
});

test('Azure distinguishes a regular registration from a restoration without quoting a price', async () => {
  const sent: { url: string; body: any; authorized: boolean }[] = [];
  await withProvider('azure', async req => {
    const body = await req.json();
    sent.push({ url: req.url, body, authorized: req.headers.get('authorization') === `Bearer ${process.env.AZURE_DOMAINS_TOKEN}` });
    if (body.keywords) return Response.json({ value: [{ name: 'sampleplus' }] });
    return Response.json({ name: body.name, available: true, domainType: body.name === sample ? 'Regular' : 'SoftDeleted' });
  }, async call => {
    const { results } = await call('discover_domain_options', discover);
    const suggestion = results.find((row: any) => row.domain === 'sampleplus.com');
    assert.deepEqual(suggestion.suggestedBy, ['azure']);
    assert.equal(suggestion.availabilitySignals[0].status, 'restricted');
    const candidate = results.find((row: any) => row.domain === sample);
    assert.equal(candidate.availability, true);
    assert.equal(candidate.availabilitySignals[0].source, 'azure');
    assert.equal(candidate.availabilitySignals[0].upstream, 'godaddy');
    assert.deepEqual(candidate.quotes, []);
    const base = `https://management.azure.com/subscriptions/${process.env.AZURE_SUBSCRIPTION_ID}/providers/Microsoft.DomainRegistration/`;
    assert.ok(sent.every(req => req.authorized && req.url.startsWith(base) && req.url.endsWith('?api-version=2024-11-01')));
    assert.ok(sent.some(req => req.url.includes('/listDomainRecommendations') && req.body.keywords === 'sample'));
    assert.ok(sent.some(req => req.url.includes('/checkDomainAvailability') && req.body.name === sample));
  });
});
