import assert from 'node:assert/strict';
import test from 'node:test';
import { withProvider } from './helpers.js';

// Synthetic messages and extension prices based on the Virtualname v1 examples
// and the Openapi 1.0.0 OAS response examples. See docs/sources/hosts-or2.json.
test('Virtualname checks only the requested full names and labels per-term extension estimates', async () => {
  const calls: Array<{ method: string; url: string; authorized: boolean; payload: unknown }> = [];
  const names = ['check-alfa.es', 'check-bravo.com', 'check-charlie.es'];
  await withProvider('virtualname', async request => {
    calls.push({ method: request.method, url: request.url,
      authorized: request.headers.get('x-tcpanel-token') === process.env.VIRTUALNAME_TOKEN &&
        !request.headers.has('authorization'), payload: request.body ? await request.json() : null });
    return request.method === 'POST'
      ? Response.json({ 'check-bravo.com': false, 'Check-Alfa.ES.': true, 'elsewhere.es': true })
      : Response.json({
        es: { currency: 'EUR', pricing: { register: { 2: '5.15', 3: '4.65' }, renew: { 1: '7' }, transfer: { 1: 0 } } },
        com: { currency: 'USD', pricing: { register: { 1: 'n/a' } } },
      });
  }, async call => {
    const { ranking, coverage } = await call('assess_domain_candidates', { query: 'check', domains: names });
    const rows = names.map(name => ranking.find((row: any) => row.domain === name));
    assert.deepEqual(rows.map(row => row.availabilitySignals[0].status), ['available', 'unavailable', 'failed']);
    assert.deepEqual(rows.map(row => row.availability), [null, false, null]);
    assert.equal(rows[0].availabilitySignals[0].source, 'virtualname');
    assert.equal(rows[0].availabilitySignals[0].upstream, 'tecnocratica');
    assert.equal(rows[0].cheapestQuote, null);
    assert.equal(rows[1].quotes.length, 0);
    const q = rows[0].quotes[0];
    assert.deepEqual([q.registrar, q.exact, q.currency, q.minimumRegistrationYears, q.registrationCost,
      q.totalInitialCost, q.renewalCost, q.transferCost], ['virtualname', false, 'EUR', 2, 5.15, 10.3, 7, 0]);
    assert.equal(coverage.partial, true);
    assert.match(rows[2].availabilitySignals[0].note, /omitted/);
  });
  assert.deepEqual(calls, [
    { method: 'POST', url: 'https://api.virtualname.net/v1/domains/domains/register/available.json',
      authorized: true, payload: { domains: names } },
    { method: 'GET', url: 'https://api.virtualname.net/v1/domains/extensions.json', authorized: true, payload: null },
  ]);
});

test('Virtualname rejects string booleans', async () => {
  await withProvider('virtualname', () => Response.json({ 'check-flag.it': 'true' }), async call => {
    const { comparison } = await call('compare_domain_prices', { domain: 'check-flag.it' });
    assert.equal(comparison.status, 'failed');
    assert.equal(comparison.consensusAvailable, null);
  });
});

test('Openapi .it checks exact messages including the typed HTTP 412 error and drops other data', async () => {
  const responses = [
    Response.json({ data: [], success: true, error: null,
      message: "Greeting OK. Login OK. Domain 'check-primo.it' is available. Logout OK." }),
    Response.json({ data: null, success: false, error: 202,
      message: "Domain '{check-secondo.it}' is NOT available." }, { status: 412 }),
    Response.json({ data: null, success: false, error: 202,
      message: "Domain '{check-altro.it}' is NOT available." }, { status: 412 }),
    Response.json({ data: [], success: true, error: null,
      message: "Greeting OK. Login OK. Domain 'check-quarto.it' is available. Logout OK. Additional content" }),
  ];
  const sent: string[] = [];
  const names = ['check-primo.it', 'check-secondo.it', 'check-terzo.it', 'check-quarto.it'];
  await withProvider('openapi-it', request => {
    if (request.method === 'GET' && request.headers.get('authorization') === 'Bearer ' + process.env.OPENAPI_IT_TOKEN &&
      !request.headers.has('x-tcpanel-token')) sent.push(request.url);
    return responses.shift()!;
  }, async call => {
    const rows = [];
    for (const domain of [...names, 'check-quinto.es', 'münchen.it']) {
      const { comparison } = await call('compare_domain_prices', { domain });
      assert.equal(comparison.availabilitySignals[0].source, 'openapi-it');
      assert.equal(comparison.availabilitySignals[0].upstream, 'registro-it');
      assert.equal(comparison.quotes.length, 0);
      assert.doesNotMatch(JSON.stringify(comparison), /check-altro|Additional content/);
      rows.push(comparison);
    }
    assert.deepEqual(rows.map(r => r.status), ['available', 'unavailable', 'failed', 'failed', 'unsupported', 'unsupported']);
    assert.deepEqual(rows.map(r => r.consensusAvailable), [true, false, null, null, null, null]);
  });
  assert.deepEqual(sent, names.map(name => 'https://domains.altravia.com/check/' + name));
});

test('Openapi .it requires separate operator approval for metered calls', async () => {
  let requests = 0;
  await withProvider('openapi-it', () => { requests++; return Response.json({}); }, async call => {
    const { coverage } = await call('compare_domain_prices', { domain: 'check-primo.it' });
    assert.match(coverage.issues[0].reason, /Metered/);
  }, { DOMAIN_METERED_PROVIDERS: '' });
  assert.equal(requests, 0);
});
