import assert from 'node:assert/strict';
import test from 'node:test';
import { withProvider } from './helpers.js';

// Synthetic fixtures. Field names and transport come from DomainsBot's
// domain_suggestion.json, Dinahosting API manual pp. 33 and 60, and the
// sample JSON envelope linked from docs/providers/icann-d.json.
test('DomainsBot v5 selects TLDs but never verifies daily zone suggestions', async () => {
  const requests: Request[] = [];
  await withProvider('domainsbot', req => {
    requests.push(req);
    return Response.json([
      { Domain: 'SAMPLE.COM.', status: 'ok', in_ga: true },
      { Domain: 'sample.com', status: 'ok' },
      { Domain: 'other.net', status: 'ok' },
      { Domain: 'hidden.com', in_ga: false },
      { Domain: 'wrong.com', bad: true },
      { Domain: 'http://invalid.com' },
      { Domain: 7 },
    ]);
  }, async call => {
    const { results } = await call('discover_domain_options', {
      query: 'sample', tlds: ['com', 'co.uk'], maxResults: 8,
    });
    const suggestions = results.filter((item: any) => item.suggestedBy.length);
    assert.equal(suggestions.length, 1);
    assert.equal(suggestions[0].domain, 'sample.com');
    assert.deepEqual(suggestions[0].suggestedBy, ['domainsbot']);
    assert.equal(suggestions[0].availability, null);
    assert.deepEqual(suggestions[0].availabilitySignals, []);
    assert.deepEqual(suggestions[0].quotes, []);
    await call('discover_domain_options', { query: 'sample', shareBrief: false, tlds: ['com'] });
  }, { DOMAINSBOT_MCP_LICENSED: 'true' });
  assert.equal(requests.length, 1);
  const url = new URL(requests[0].url);
  assert.equal(url.origin + url.pathname, 'https://api-2445581410012.apicast.io/v5/recommend');
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    apikey: 'fixture', q: 'sample', tld_only: 'com,co.uk', max_results: '8',
  });
});

test('DomainsBot standard site-display terms cannot enable downstream searches', async () => {
  let count = 0;
  await withProvider('domainsbot', () => {
    count++;
    return Response.json([]);
  }, async call => {
    const response = await call('discover_domain_options', { query: 'sample', tlds: ['com'] });
    assert.equal(response.coverage.partial, true);
  }, { DOMAINSBOT_MCP_LICENSED: 'false' });
  assert.equal(count, 0);
});

test('Dinahosting distinguishes registrar status from a EUR tariff and uses separate price commands', async () => {
  const commands: URLSearchParams[] = [];
  const requests: Request[] = [];
  await withProvider('dinahosting', async req => {
    requests.push(req);
    const body = new URLSearchParams(await req.text());
    commands.push(body);
    const command = body.get('command');
    const action = body.get('action');
    const data = command === 'Domain_CheckForRegister' ? true :
      action === 'create' ? 12.34 : action === 'renew' ? '14.15' : '10';
    return Response.json({ command, responseCode: 1000, data });
  }, async call => {
    const { comparison } = await call('compare_domain_prices', { domain: 'SAMPLE.com.es.' });
    const [check] = comparison.availabilitySignals;
    const [price] = comparison.quotes;
    assert.deepEqual([check.source, check.status, check.evidence, comparison.consensusAvailable],
      ['dinahosting', 'available', 'registrar', null]);
    assert.deepEqual([price.registrar, price.currency, price.registrationCost, price.renewalCost,
      price.transferCost, price.exact, comparison.cheapestQuote], ['dinahosting', 'EUR', 12.34, 14.15, 10, false, null]);
  });
  assert.equal(commands.length, 4);
  for (const req of requests) {
    assert.equal(req.url, 'https://dinahosting.com/special/api.php');
    assert.equal(req.method, 'POST');
    assert.equal(req.headers.get('authorization'), 'Basic ' + Buffer.from('fixture:fixture').toString('base64'));
  }
  assert.deepEqual(Object.fromEntries(commands[0]), {
    command: 'Domain_CheckForRegister', responseType: 'Json', domain: 'sample.com.es',
  });
  assert.deepEqual(commands.slice(1).map(item => Object.fromEntries(item)), ['create', 'renew', 'transfer'].map(
    action => ({ command: 'Billing_Price_Domain', responseType: 'Json', action, tld: 'com.es', period: '1', currency: 'EUR' })));
});

test('Dinahosting rejects error envelopes, non-booleans and echoed private fields', async () => {
  await withProvider('dinahosting', async req => {
    const body = new URLSearchParams(await req.text());
    if (body.get('command') === 'Domain_CheckForRegister') {
      return Response.json({ responseCode: 1000, data: 'false' });
    }
    return Response.json({ responseCode: 3607, errors: [{ message: 'private-echo' }], data: 0 });
  }, async call => {
    const data = await call('compare_domain_prices', { domain: 'example.com' });
    assert.equal(data.comparison.availabilitySignals[0].status, 'failed');
    assert.deepEqual(data.comparison.quotes, []);
    assert.ok(!JSON.stringify(data).includes('private-echo'));
  });
});
