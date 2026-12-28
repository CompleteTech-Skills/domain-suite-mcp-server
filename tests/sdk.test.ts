import assert from 'node:assert/strict';
import net from 'node:net';
import tls from 'node:tls';
import { fileURLToPath } from 'node:url';
import { Duplex } from 'node:stream';
import test, { mock } from 'node:test';
import { withProvider } from './helpers.js';
import { mockEpp, eppEnv } from './fixtures/epp/socket.js';

// Hand-built response envelopes based on the contracts linked in docs/providers/sdk.json.
// Deliberately reversed, incomplete, malformed and mixed-currency responses are synthetic.
const sample = 'sample.com';
const domains = [sample, 'other.com', 'omitted.com'];
const query = 'sample';
const row = (ranking: any[], name: string) => ranking.find(item => item.domain === name);
const noHttp = () => { throw new Error('Unexpected HTTP'); };

test('apiverve matches batch echoes, estimates weekly ranges and does not infer eligibility from RDAP', async () => {
  let request: Request | undefined;
  await withProvider('apiverve', req => {
    request = req;
    return Response.json({ status: 'ok', count: 3, rateLimited: 1, results: [
      { status: 'ok', error: null, data: { domain: 'OTHER.com.', available: false, source: 'whois', lifecycle: 'registered' } },
      { status: 'error', error: 'untrusted', data: null },
      { status: 'ok', error: null, data: { domain: sample, source: 'rdap', available: true, pricing: {
        tld: 'com', currency: 'USD', updatedAt: '2026-12-23T01:00:00Z', registration: { low: 8, high: 12 },
        renewal: { low: 12, high: 19 }, transfer: null, premiumLikely: true,
      } } },
    ] });
  }, async call => {
    const { ranking, coverage } = await call('assess_domain_candidates', { domains, query });
    assert.equal(coverage.partial, true);
    assert.match(JSON.stringify(coverage), /rate-limited some items/);
    assert.equal(request?.url, 'https://api.apiverve.com/v1/domainavailability/batch');
    assert.equal(request?.headers.get('x-api-key'), 'fixture');
    assert.deepEqual(await request!.json(), { requests: domains.map(domain => ({ domain })) });
    assert.equal(row(ranking, sample).availability, null);
    assert.equal(row(ranking, sample).availabilitySignals[0].source, 'apiverve');
    assert.equal(row(ranking, 'other.com').status, 'registered');
    assert.equal(row(ranking, 'omitted.com').status, 'failed');
    const [quote] = row(ranking, sample).quotes;
    assert.equal(quote.exact, false);
    assert.equal(quote.registrar, 'apiverve');
    assert.equal(quote.registrationCost, 8);
    assert.equal(quote.renewalCost, 12);
    assert.equal(quote.transferCost, undefined);
  });
});

test('nicnames selects the shortest offered CREATE period and preserves ISO currency', async () => {
  let request: Request | undefined;
  await withProvider('nicnames', req => {
    request = req;
    return Response.json({ domainName: sample, availableFor: 'CREATE', tier: 'PREMIUM', price: [
      { amt: 70, ccy: 978, op: 'CREATE', period: { unit: 'YEARS', value: 3 } },
      { amt: 50, ccy: 978, op: 'CREATE', period: { unit: 'YEARS', value: 2 } },
      { amt: 31, ccy: 840, op: 'RENEW', period: { unit: 'YEARS', value: 1 } },
    ] });
  }, async call => {
    const { comparison } = await call('compare_domain_prices', { domain: sample });
    assert.equal(request?.url, 'https://api.nicnames.com/2/domain/sample.com/check');
    assert.equal(request?.headers.get('x-api-key'), 'fixture');
    assert.equal(comparison.availabilitySignals[0].source, 'nicnames');
    assert.equal(comparison.availabilitySignals[0].status, 'premium');
    const [quote] = comparison.quotes;
    assert.equal(quote.registrar, 'nicnames');
    assert.equal(quote.exact, true);
    assert.equal(quote.totalInitialCost, 50);
    assert.equal(quote.currency, 'EUR');
    assert.equal(quote.registrationCost, undefined);
    assert.equal(quote.renewalCost, undefined);
    assert.equal(comparison.cheapestQuote, null);
  });
});

test('metaregistrar does not turn a premium increment into a full quote', async () => {
  let request: Request | undefined;
  await withProvider('metaregistrar', req => {
    request = req;
    return Response.json({ status: 'ok', results: [
      { name: domains[1], available: false, premium: false },
      { name: 'SAMPLE.COM.', available: true, premium: true, premiumPrice: 77, premiumPriceCurrency: 'EUR' },
    ] });
  }, async call => {
    const { ranking } = await call('assess_domain_candidates', { domains, query });
    assert.equal(request?.url, 'https://api.metaregistrar.com/domain/check');
    assert.equal(request?.headers.get('token'), 'fixture');
    assert.deepEqual(await request!.json(), { name: domains });
    assert.equal(row(ranking, sample).availabilitySignals[0].source, 'metaregistrar');
    assert.equal(row(ranking, sample).quotes[0].registrar, 'metaregistrar');
    assert.equal(row(ranking, sample).quotes[0].reportedAmount, 77);
    assert.equal(row(ranking, sample).quotes[0].registrationCost, undefined);
    assert.equal(row(ranking, domains[1]).availability, false);
    assert.equal(row(ranking, domains[2]).status, 'failed');
  });
});

test('oxxa parses the order and price details, ignoring the cost of the API request', async () => {
  const requests: URL[] = [];
  await withProvider('oxxa', req => {
    const url = new URL(req.url);
    requests.push(url);
    const op = url.searchParams.get('command');
    const payload = op === 'domain_check' ? '<sld>sample</sld><status_code>XMLOK 10</status_code>'
      : '<status_code>XMLOK 27</status_code><details><id1><commandname>register</commandname>' +
        '<tld>com</tld><currency>EUR</currency><period>1</period><price>11.27</price></id1></details>';
    return new Response('<channel><order><command>' + op + '</command><tld>com</tld><price>0</price>' +
      payload + '<order_complete>TRUE</order_complete><done>TRUE</done></order></channel>');
  }, async call => {
    const { comparison } = await call('compare_domain_prices', { domain: sample });
    assert.equal(requests.length, 2);
    assert.equal(requests[0].origin + requests[0].pathname, 'https://api.oxxa.com/command.php');
    assert.equal(requests[0].searchParams.get('apiuser'), 'fixture');
    assert.equal(requests[0].searchParams.get('apipassword'), 'fixture');
    assert.equal(requests[0].searchParams.get('sld'), 'sample');
    assert.equal(requests[1].searchParams.get('command'), 'pricecheck');
    assert.equal(comparison.availabilitySignals[0].source, 'oxxa');
    assert.equal(comparison.availabilitySignals[0].status, 'unavailable');
    assert.equal(comparison.quotes[0].registrar, 'oxxa');
    assert.equal(comparison.quotes[0].registrationCost, 11.27);
    assert.equal(comparison.quotes[0].exact, false);
  });
});

test('nameslink CLI uses isolated JSON reads for suggestions, native batches, estimates and resale', async () => {
  await withProvider('nameslink', noHttp, async call => {
    const { ranking } = await call('assess_domain_candidates', { domains, query });
    assert.equal(row(ranking, sample).availabilitySignals[0].source, 'nameslink');
    assert.equal(row(ranking, sample).availabilitySignals[0].status, 'available');
    assert.equal(row(ranking, sample).quotes[0].registrar, 'nameslink');
    assert.equal(row(ranking, sample).quotes[0].exact, false);
    assert.equal(row(ranking, sample).quotes[0].currency, 'CNY');
    assert.equal(row(ranking, sample).quotes[0].reportedAmount, 42);
    const response = await call('discover_domain_options', { query, tlds: ['com'], maxResults: 3 });
    assert.deepEqual(row(response.results, sample).suggestedBy, ['nameslink']);
    const { listings } = await call('search_domain_listings', { query: '--endpoint=invalid', limit: 5 });
    assert.equal(listings[0].provider, 'nameslink');
    assert.equal(listings[0].domain, 'resale.com');
    assert.equal(listings[0].price, 1234);
    assert.equal(listings[0].currency, undefined);
  }, { NAMESLINK_CLI_SCRIPT: fileURLToPath(new URL('./fixtures/sdk/bin/nameslink.mjs', import.meta.url)),
    NAMESLINK_SECRET_KEY: 'synthetic' });
});

test('realtime-adac processes streamed JSON suggestions and a separate premium check', async () => {
  const actions: any[] = [];
  const urls: string[] = [];
  await withProvider('realtime-adac', async req => {
    const body = await req.json();
    actions.push(body);
    urls.push(req.url);
    const event = { domain_name: sample, suffix: 'com', status: 1 };
    return body.action === 'suggest' ?
      new Response(JSON.stringify({ action: 'suggestion', data: event }) + '\n{"action":"done"}\n') :
      Response.json({ action: 'domain_status', data: { ...event, domain_name: body.data.input, type: 'premium',
        price: 12345, currency: 'USD' } });
  }, async call => {
    const { results } = await call('discover_domain_options', { query, maxResults: 1, tlds: ['com'] });
    assert.deepEqual(results[0].suggestedBy, ['realtime-adac']);
    assert.equal(results[0].availabilitySignals[0].source, 'realtime-adac');
    assert.equal(results[0].availabilitySignals[0].status, 'premium');
    assert.equal(results[0].quotes[0].registrar, 'realtime-adac');
    assert.equal(results[0].quotes[0].reportedAmount, 123.45);
    assert.deepEqual(actions[0], { api_key: 'fixture', action: 'suggest', data: { input: query } });
    assert.equal(actions[1].action, 'check');
    assert.ok(urls.every(url => url === 'https://adac.api.yoursrs.com/action'));
  });
});

test('realtime-register requires STARTTLS before credentials and maps reordered IsProxy lines', async () => {
  const lines: string[] = [];
  const sockets: Duplex[] = [];
  const tcp = mock.method(net, 'createConnection', () => {
    const raw = new Duplex({ read() {}, write(data, _, done) {
      lines.push(data.toString());
      raw.push('100 OK\r\n');
      done();
    } });
    sockets.push(raw);
    setImmediate(() => raw.emit('connect'));
    return raw;
  });
  const connections: tls.ConnectionOptions[] = [];
  const secure = mock.method(tls, 'connect', (options: tls.ConnectionOptions) => {
    connections.push(options);
    const socket = new Duplex({ read() {}, write(data, _, done) {
      lines.push(data.toString());
      socket.push(data.toString().startsWith('LOGIN ') ? '100 Login ok\r\n' :
        data.toString().startsWith('ENABLE') ? '100 OK\r\n' :
          'other.com not available\r\nSAMPLE.COM available (type=premium,price=20,currency=EUR)\r\n');
      done();
    } });
    Object.assign(socket, { authorized: true });
    sockets.push(socket);
    setImmediate(() => socket.emit('secureConnect'));
    return socket;
  });
  let priceRequest: Request | undefined;
  try {
    await withProvider('realtime-register', req => {
      priceRequest = req;
      return Response.json({ prices: [{ product: '.com', action: 'register', currency: 'EUR', price: 444 }] });
    }, async call => {
      const { ranking } = await call('assess_domain_candidates', { domains: domains.slice(0, 2), query });
      assert.equal(row(ranking, sample).availabilitySignals[0].source, 'realtime-register');
      assert.equal(row(ranking, sample).availabilitySignals[0].status, 'premium');
      assert.equal(row(ranking, sample).quotes[0].reportedAmount, 20);
      assert.equal(row(ranking, domains[1]).availability, false);
      assert.equal(row(ranking, domains[1]).quotes[0].reportedAmount, 4.44);
      assert.equal(row(ranking, domains[1]).quotes[0].exact, false);
      assert.equal(row(ranking, domains[1]).quotes[0].registrar, 'realtime-register');
      assert.equal(priceRequest?.url, 'https://api.yoursrs.com/v2/customers/account/pricelist');
      assert.equal(priceRequest?.headers.get('authorization'), 'ApiKey fixture');
      assert.deepEqual(lines, ['STARTTLS\r\n', 'LOGIN fixture\r\n', 'ENABLE premium\r\n',
        'IS sample.com\r\nIS other.com\r\nQUIT\r\n']);
      assert.equal(connections[0].servername, 'is.yoursrs.com');
      assert.equal(connections[0].rejectUnauthorized, true);
      assert.ok(sockets.every(s => s.destroyed));
    }, { REALTIME_REGISTER_CUSTOMER: 'account' });
  } finally {
    tcp.mock.restore();
    secure.mock.restore();
  }
});

test('IsProxy refuses a failed STARTTLS transition without transmitting the key or name', async () => {
  const sent: string[] = [];
  const tcp = mock.method(net, 'createConnection', () => {
    const raw = new Duplex({ read() {}, write(data, _, done) {
      sent.push(data.toString());
      raw.push('400 Login required\r\n');
      done();
    } });
    setImmediate(() => raw.emit('connect'));
    return raw;
  });
  try {
    await withProvider('realtime-register', noHttp, async call => {
      const { comparison } = await call('compare_domain_prices', { domain: sample });
      assert.equal(comparison.availabilitySignals[0].status, 'failed');
      assert.deepEqual(sent, ['STARTTLS\r\n']);
    });
  } finally {
    tcp.mock.restore();
  }
});

for (const [id, suffix, hostname] of [
  ['epp-pandi', 'id', 'epp.fixture.invalid'], ['epp-hostmaster-ua', 'com.ua', 'epp.hostmaster.ua'],
  ['epp-nixi', 'in', 'epp.fixture.invalid'],
  ['epp-metaregistrar', 'nl', 'epp.fixture.invalid'],
]) {
  test(id + ' handles native EPP check and partial responses', async () => {
    const first = 'sample.' + suffix;
    const second = 'other.' + suffix;
    const wire = mockEpp(first, second, {
      domainUri: suffix === 'com.ua' ? 'http://hostmaster.ua/epp/domain-1.1' : undefined,
      extensionData: suffix === 'id' ? '<f:chkData xmlns:f="urn:ietf:params:xml:ns:epp:fee-1.0">' +
        '<f:cd avail="1"><f:objID>sample.id</f:objID><f:class>Premium</f:class></f:cd></f:chkData>' : undefined,
    });
    try {
      await withProvider(id, noHttp, async call => {
        const omitted = 'omitted.' + suffix;
        const requested = suffix === 'in' ? [first, second] : [first, second, omitted];
        const { ranking } = await call('assess_domain_candidates', { domains: requested, query });
        assert.equal(row(ranking, first).availabilitySignals[0].source, id);
        assert.equal(row(ranking, first).availability, suffix === 'nl' ? null : true);
        assert.equal(row(ranking, first).status, suffix === 'nl' ? 'unknown' : suffix === 'id' ? 'premium' : 'available');
        assert.equal(row(ranking, second).status, 'reserved');
        if (suffix !== 'in') assert.equal(row(ranking, omitted).status, 'failed');
        assert.equal(wire.connections[0].host, hostname);
        assert.equal(wire.connections[0].port, suffix === 'nl' ? 7000 : 700);
        assert.equal(wire.frames.length, 3);
      }, eppEnv(id, suffix));
    } finally {
      wire.restore();
    }
  });
}

test('metered requests require explicit access and untrusted response bodies never escape', async () => {
  let count = 0;
  await withProvider('apiverve', () => { count++; return new Response('untrusted'); }, async call => {
    await call('compare_domain_prices', { domain: sample });
    assert.equal(count, 0);
  }, { DOMAIN_METERED_PROVIDERS: undefined });
  await withProvider('apiverve', () => { count++; return new Response('untrusted'); }, async call => {
    const result = await call('compare_domain_prices', { domain: sample });
    assert.equal(count, 1);
    assert.equal(result.comparison.status, 'failed');
    assert.doesNotMatch(JSON.stringify(result), /untrusted|fixture/);
  });
});
