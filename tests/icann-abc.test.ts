import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { withProvider } from './helpers.js';

// Synthetic contracts. SOAP fields and action names from the two Ascio WSDLs
// and BookMyName RPC examples. JSON envelopes from the referenced API guides.
// The corresponding public references are listed in docs/providers/icann-abc.json.
function soap(method: string, result: string) {
  return new Response('<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body><' +
    method + 'Response>' + result + '</' + method + 'Response></s:Body></s:Envelope>');
}

const rate = (order: string, amount: string) =>
  '<PriceInfo><Product><ObjectType>DomainType</ObjectType><OrderType>' + order +
  '</OrderType><Tld>com</Tld><Period>1</Period></Product><Price>' + amount + '</Price></PriceInfo>';

test('Ascio v3 live availability and premium prices, distinct from the historical catalog', async () => {
  const requests: [string, string | null, string][] = [];
  await withProvider('ascio', async req => {
    const body = await req.text();
    requests.push([req.url, req.headers.get('soapaction'), body]);
    const premium = body.includes('premium.com');
    if (body.includes('<GetPrices ')) {
      return soap('GetPrices', '<GetPricesResult><ResultCode>200</ResultCode><Currency>EUR</Currency><Prices>' +
        rate('Register', '12.50') + rate('Transfer', '10.99') + '</Prices></GetPricesResult>');
    }
    const fields = premium ?
      '<ResultCode>203</ResultCode><DomainName>PREMIUM.COM.</DomainName><DomainType>Premium</DomainType>' +
      '<Currency>CAD</Currency><Prices>' + rate('Register', '285') + rate('Renew', '95') + '</Prices>' :
      '<ResultCode>200</ResultCode><DomainName>stale.com</DomainName><ResultMessage>Based on old data</ResultMessage>';
    return soap('AvailabilityInfo', '<AvailabilityInfoResult>' + fields + '</AvailabilityInfoResult>');
  }, async call => {
    const { comparison } = await call('compare_domain_prices', { domain: 'premium.com' });
    assert.equal(comparison.consensusAvailable, true);
    const [quote] = comparison.quotes;
    assert.deepEqual([quote.registrar, quote.exact, quote.currency, quote.registrationCost, quote.renewalCost, quote.premium],
      ['ascio', true, 'CAD', 285, 95, true]);
    assert.equal(comparison.cheapestQuote, null);
    const stale = await call('compare_domain_prices', { domain: 'stale.com' });
    assert.equal(stale.comparison.consensusAvailable, null);
    assert.equal(stale.comparison.availabilitySignals[0].evidence, 'indexed');
    const [estimate] = stale.comparison.quotes;
    assert.deepEqual([estimate.registrar, estimate.exact, estimate.registrationCost, estimate.transferCost],
      ['ascio', false, 12.5, 10.99]);
  }, { ASCIO_PASSWORD: 'a<&b' });
  assert.equal(requests[0][0], 'https://aws.ascio.com/v3/AscioService.svc');
  assert.equal(requests[0][1], '"AvailabilityInfo"');
  assert.match(requests[0][2], /<Password>a&lt;&amp;b<\/Password>/);
  assert.match(requests[0][2], /<t:DomainName>premium.com<\/t:DomainName><t:Quality>Live<\/t:Quality>/);
  assert.equal(requests.at(-1)?.[1], '"GetPrices"');
});

test('Ascio SOAP v2 batches by suffix, correlates reordered records and closes its session', async () => {
  const requests: string[] = [];
  await withProvider('ascio-batch', async req => {
    requests.push(await req.text());
    const op = req.headers.get('soapaction')!.split('/').pop()!.replace('"', '');
    if (op === 'LogIn') {
      return soap(op, '<LogInResult><ResultCode>200</ResultCode></LogInResult><sessionId>temporary</sessionId>');
    }
    if (op === 'LogOut') return soap(op, '<LogOutResult><ResultCode>200</ResultCode></LogOutResult>');
    const item = (domain: string, code: number) => '<AvailabilityCheckResult><DomainName>' + domain +
      '</DomainName><Quality>Live</Quality><StatusCode>' + code + '</StatusCode></AvailabilityCheckResult>';
    return soap(op, '<AvailabilityCheckResult><ResultCode>200</ResultCode></AvailabilityCheckResult><results>' +
      item('second.com', 201) + item('first.com', 200) + '</results>');
  }, async call => {
    const response = await call('assess_domain_candidates', { query: 'first', domains: ['first.com', 'second.com', 'third.com'] });
    assert.doesNotMatch(JSON.stringify(response), /temporary/);
    assert.deepEqual(Object.fromEntries(response.ranking.map((row: any) => {
      assert.equal(row.availabilitySignals[0].source, 'ascio-batch');
      return [row.domain, row.availabilitySignals[0].status];
    })), { 'first.com': 'available', 'second.com': 'unavailable', 'third.com': 'failed' });
  });
  assert.equal(requests.length, 3);
  assert.match(requests[0], /<LogIn .*<Account>fixture<\/Account>/);
  assert.match(requests[1], /<domains><string>first<\/string><string>second<\/string><string>third<\/string><\/domains>/);
  assert.match(requests[2], /<LogOut .*<sessionId>temporary<\/sessionId>/);
});

test('Beget separates WHOIS hints from registry evidence and strips account fields', async () => {
  const calls: [string, URLSearchParams][] = [];
  await withProvider('beget', async req => {
    const params = new URLSearchParams(await req.text());
    calls.push([req.url, params]);
    const result = req.url.endsWith('getZoneList') ? [{ zone: 'de', id: '3', price: '75', price_renew: '89' }] :
      { may_be_registered: true, in_system: false, pay_type: 'money', price: 80, balance: 239.22 };
    return Response.json({ status: 'success', answer: { status: 'success', result } });
  }, async call => {
    const { comparison } = await call('compare_domain_prices', { domain: 'sample.de' });
    assert.doesNotMatch(JSON.stringify(comparison), /balance|239.22/);
    assert.equal(comparison.consensusAvailable, null);
    assert.equal(comparison.availabilitySignals[0].evidence, 'whois');
    const [quote] = comparison.quotes;
    assert.deepEqual([quote.exact, quote.registrar, quote.currency, quote.registrationCost], [true, 'beget', 'UNKNOWN', 80]);
    const negative = await call('compare_domain_prices', { domain: 'café.de' });
    assert.equal(negative.comparison.status, 'unsupported');
    const [estimate] = negative.comparison.quotes;
    assert.deepEqual([estimate.exact, estimate.registrar, estimate.renewalCost], [false, 'beget', 89]);
  });
  assert.equal(calls[1][0], 'https://api.beget.com/api/domain/checkDomainToRegister');
  assert.equal(calls[1][1].get('passwd'), 'fixture');
  assert.deepEqual(JSON.parse(calls[1][1].get('input_data')!), { hostname: 'sample', zone_id: 3, period: 1 });
});

test('cdmon accepts a strict boolean on successful responses only', async () => {
  const calls: unknown[] = [];
  for (const available of [true, 'true']) {
    await withProvider('cdmon', async req => {
      calls.push([req.url, req.method, req.headers.get('apikey'), await req.json()]);
      return Response.json({ status: 'ok', data: { result: { available } } });
    }, async call => {
      const { comparison } = await call('compare_domain_prices', { domain: 'sample.es' });
      assert.equal(comparison.availabilitySignals[0].source, 'cdmon');
      assert.equal(comparison.availabilitySignals[0].status, available === true ? 'available' : 'failed');
      assert.equal(comparison.consensusAvailable, null);
    });
  }
  assert.deepEqual(calls[0], ['https://api-domains.cdmon.services/api-domains/check', 'POST', 'fixture',
    { data: { domain: 'sample.es' } }]);
});

test('BookMyName correlates same-label TLD maps independently from exact RPC errors', async () => {
  const requests: string[] = [];
  await withProvider('bookmyname', async req => {
    requests.push(await req.text());
    const pair = (k: string, v: string) => '<item><key>' + k + '</key><value>' + v + '</value></item>';
    if (requests.length === 1) return soap('domain_multicheck', '<return>' +
      pair('retcode', '1') + pair('retval', '1') + pair('retfields', pair('fr', '2') + pair('com', '1')) + '</return>');
    return soap('domain_check', '<return><retcode>-1</retcode><retval>-4</retval></return>');
  }, async call => {
    const { ranking } = await call('assess_domain_candidates', { query: 'sample',
      domains: ['sample.com', 'sample.fr', 'sample.org', 'another.net'] });
    assert.deepEqual(Object.fromEntries(ranking.map((r: any) => {
      assert.equal(r.availabilitySignals[0].source, 'bookmyname');
      return [r.domain, r.availabilitySignals[0].status];
    })), { 'sample.com': 'available', 'sample.fr': 'reserved', 'sample.org': 'failed', 'another.net': 'unavailable' });
  }, { BOOKMYNAME_ID: 'example&partner' });
  assert.equal(requests.length, 2);
  assert.match(requests[0], /<b:domain_multicheck>.*example&amp;partner.*>com fr org</);
  assert.match(requests[1], /<b:domain_check>.*>another.net</);
});

test('Com Laude exact DNS batches preserve unresolved status without releasing nameserver data', async () => {
  const calls: unknown[] = [];
  await withProvider('comlaude', async req => {
    calls.push([req.url, req.headers.get('authorization'), await req.json()]);
    return Response.json({ status_code: 200, errors: [], data: [
      { domain: 'second.com', status: 'taken', nameservers: ['ns.private.invalid'] },
      { domain: 'FIRST.COM.', status: 'available', nameservers: [] },
    ] });
  }, async call => {
    const domains = ['first.com', 'second.com', 'third.com'];
    const { ranking } = await call('assess_domain_candidates', { query: 'first', domains });
    assert.deepEqual(calls, [['https://api.comlaude.com/domains/check', 'Bearer fixture', { domain_names: domains }]]);
    assert.doesNotMatch(JSON.stringify(ranking), /private.invalid/);
    for (const row of ranking) {
      const [signal] = row.availabilitySignals;
      assert.equal(signal.source, 'comlaude');
      assert.equal(row.availability, null);
      if (row.domain === 'third.com') assert.equal(signal.status, 'failed');
      else {
        assert.equal(signal.evidence, 'dns');
        assert.equal(signal.note, row.domain === 'first.com' ? 'No DNS delegation observed.' : 'DNS delegation observed.');
      }
    }
  });
});

test('0.link searches a label and uses one-year quotes to verify exact names', async () => {
  const calls: any[] = [];
  await withProvider('zero-link', async req => {
    const body = await req.json() as any;
    calls.push([req.url, req.headers.get('authorization'), body]);
    const price = { currency: 'USD', registration: 12, total: 12 };
    if (req.url.endsWith('/search')) return Response.json({ results: [{ name: 'sample.com', available: true, price }] });
    const quotes = body.domains.slice().reverse().filter((r: any) => r.name !== 'omitted.com')
      .map((row: any) => ({ ...row, price, available: row.name === 'sample.com' }));
    return Response.json({ quotes });
  }, async call => {
    const { ranking } = await call('assess_domain_candidates', { query: 'sample',
      domains: ['sample.com', 'second.com', 'omitted.com'] });
    assert.deepEqual(Object.fromEntries(ranking.map((r: any) => {
      assert.equal(r.availabilitySignals[0].source, 'zero-link');
      return [r.domain, r.availabilitySignals[0].status];
    })), { 'sample.com': 'available', 'second.com': 'unavailable', 'omitted.com': 'failed' });
    const offer = ranking.find((r: any) => r.domain === 'sample.com').quotes[0];
    assert.deepEqual([offer.registrar, offer.exact, offer.totalInitialCost, offer.currency], ['zero-link', true, 12, 'USD']);
    const { results } = await call('discover_domain_options', { query: 'sample', tlds: ['com'],
      maxResults: 3, includeUnavailable: true });
    assert.ok(results.some((r: any) => r.domain === 'sample.com' && r.suggestedBy.includes('zero-link')));
  });
  assert.deepEqual(calls[0], ['https://api.0.link/api/domains/quote', 'Bearer fixture',
    { domains: ['sample.com', 'second.com', 'omitted.com'].map(name => ({ name, years: 1 })) }]);
  assert.deepEqual(calls[1], ['https://api.0.link/api/domains/search', 'Bearer fixture', { query: 'sample', tlds: ['com'] }]);
});

test('CertPing separates multi-year amounts, popular extensions and cached catalog rates', async () => {
  const calls: string[] = [];
  await withProvider('certping', async req => {
    const url = new URL(req.url);
    calls.push(req.url);
    if (req.headers.get('authorization') !== 'Bearer fixture') return new Response(null, {status: 401});
    const price = { tld: 'com', registrationPrice: 13, renewalPrice: 14, transferPrice: 13.4 };
    if (url.pathname.endsWith('/prices')) return Response.json({ currency: 'USD', prices: [{ ...price,
      registrationTerm: { years: 1, total: 13 }, renewalTerm: { years: 1, total: 14 } }] });
    const query = url.searchParams.get('domain') ?? url.searchParams.get('name')!;
    const domain = query.includes('.') ? query : query + '.com';
    const taken = domain === 'taken.com';
    return Response.json({ query, currency: 'USD', results: [{
      domain, availability: taken ? 'TAKEN' : 'AVAILABLE', purchasable: !taken, premium: false,
      ...(domain.endsWith('.ai') ? { tld: 'ai', registrationPrice: null, renewalPrice: null,
        transferPrice: 13.4, registrationTerms: [{ years: 2, total: 140 }] } :
        { ...price, registrationTerms: [{ years: 1, total: 13 }] }),
    }] });
  }, async call => {
    const { comparison } = await call('compare_domain_prices', { domain: 'sample.ai' });
    assert.equal(comparison.consensusAvailable, null);
    assert.equal(comparison.availabilitySignals[0].source, 'certping');
    const q = comparison.quotes[0];
    assert.deepEqual([q.registrar, q.exact, q.registrationCost, q.totalInitialCost, q.minimumRegistrationYears],
      ['certping', true, undefined, 140, 2]);
    const { results } = await call('discover_domain_options', { query: 'sample', tlds: ['com'],
      maxResults: 3, includeUnavailable: true });
    assert.ok(results.some((r: any) => r.domain === 'sample.com' && r.suggestedBy.includes('certping')));
    for (let i = 0; i < 2; i++) {
      const taken = await call('compare_domain_prices', { domain: 'taken.com' });
      const tariff = taken.comparison.quotes[0];
      assert.deepEqual([tariff.registrar, tariff.exact, tariff.registrationCost], ['certping', false, 13]);
    }
  });
  const prefix = 'https://dns-api.certping.com/api/v1/domains/token-api/domains/';
  assert.equal(calls[0], prefix + 'availability?domain=sample.ai');
  assert.ok(calls.includes(prefix + 'availability?name=sample'));
  assert.equal(calls.filter(call => call === prefix + 'prices').length, 1);
});

test('Ascio v2 reserves capacity to log out after a throttled check', async () => {
  const requests: string[] = [];
  await withProvider('ascio-batch', async req => {
    const op = req.headers.get('soapaction')!.split('/').pop()!.replace('"', '');
    requests.push(op);
    if (op === 'LogIn') return soap(op,
      '<LogInResult><ResultCode>200</ResultCode></LogInResult><sessionId>temporary</sessionId>');
    if (op === 'LogOut') return soap(op, '<LogOutResult><ResultCode>200</ResultCode></LogOutResult>');
    return new Response(null, { status: 429, headers: { 'Retry-After': '60' } });
  }, async call => {
    const { comparison } = await call('compare_domain_prices', { domain: 'sample.com' });
    assert.equal(comparison.availabilitySignals[0].status, 'failed');
  });
  assert.deepEqual(requests, ['LogIn', 'AvailabilityCheck', 'LogOut']);
});
