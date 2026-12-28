import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withProvider } from './helpers.js';

// Synthetic RPC/encoded envelopes follow DTVBinding and the message parts in
// soap.wsdl.xml, with codes and price fields from API 3.62 pp. 4–5, 18, 40, 44–50.
const authorized = { DOMENY_TV_PARTNER_WEBSITE: 'true' };
function reply(command: string, fields: string) {
  const part = command === 'getPrice' ? 'args' : 'result';
  return new Response('<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body>' +
    '<d:' + command + 'Response xmlns:d="urn:xmethods-delayed-quotes"><' + part + '>' +
    fields + '</' + part + '></d:' + command + 'Response></s:Body></s:Envelope>');
}

test('Domeny.tv sends a single canonical check and caches the PLN estimate for the extension', async () => {
  const calls: { url: string; action: string | null; payload: string }[] = [];
  await withProvider('domeny-tv', async req => {
    const action = req.headers.get('SOAPAction');
    calls.push({ url: req.url, action, payload: await req.text() });
    return action?.includes('getPrice')
      ? reply('getPrice', '<result>1000</result><ext>pl</ext><prices><registration>13.20</registration>' +
        '<renewal>35.00</renewal><transfer>undefined</transfer></prices>')
      : reply('checkDomain', '<result>1000</result>');
  }, async call => {
    for (const domain of ['Atlas.PL.', 'cedar.pl']) {
      const { comparison } = await call('compare_domain_prices', { domain });
      assert.equal(comparison.availabilitySignals[0].source, 'domeny-tv');
      assert.equal(comparison.availabilitySignals[0].status, 'available');
      assert.equal(comparison.consensusAvailable, null);
      assert.equal(comparison.cheapestQuote, null);
      const quote = comparison.quotes[0];
      assert.equal(quote.registrar, 'domeny-tv');
      assert.equal(quote.registrationCost, 13.2);
      assert.equal(quote.renewalCost, 35);
      assert.equal(quote.transferCost, undefined);
      assert.equal(quote.exact, false);
      assert.equal(quote.currency, 'PLN');
    }
    await call('compare_domain_prices', { domain: 'atlas.pl' });
  }, { ...authorized, DOMENY_TV_LOGIN: 'mock&only' });
  assert.equal(calls.length, 3);
  assert.equal(calls[0].url, 'https://www.domeny.tv/regapi/soap.php');
  assert.equal(calls[0].action, '"urn:xmethods-delayed-quotes#checkDomain"');
  assert.match(calls[0].payload, /<d:checkDomain><args><login[^>]*>mock&amp;only<\/login><password[^>]*>fixture<\/password><domain[^>]*>atlas.pl<\/domain>/);
  assert.equal(calls[1].action, '"urn:xmethods-delayed-quotes#getPrice"');
  assert.match(calls[1].payload, /<ext[^>]*>pl<\/ext>/);
});

test('Domeny.tv only requests extended pricing for a specific premium indication', async () => {
  const actions: (string | null)[] = [];
  await withProvider('domeny-tv', req => {
    actions.push(req.headers.get('SOAPAction'));
    return actions.length === 1 ? reply('checkDomain', '<result>1002</result>')
      : reply('checkDomainExtended', '<result>1000</result><price>610</price><premium>true</premium>');
  }, async call => {
    const { comparison } = await call('compare_domain_prices', { domain: 'glacier.art' });
    assert.equal(comparison.availabilitySignals[0].status, 'premium');
    const quote = comparison.quotes[0];
    assert.equal(quote.registrar, 'domeny-tv');
    assert.equal(quote.exact, true);
    assert.equal(quote.reportedAmount, 610);
    assert.equal(quote.currency, 'UNKNOWN');
    assert.equal(comparison.cheapestQuote, null);
  }, authorized);
  assert.deepEqual(actions, ['"urn:xmethods-delayed-quotes#checkDomain"', '"urn:xmethods-delayed-quotes#checkDomainExtended"']);
});

test('Domeny.tv refuses automated screening, absent partner attestation and repeated failures', async () => {
  let count = 0;
  const fail = () => {
    count++;
    return reply('checkDomain', '<result>1000</result><result>9999</result><message>private</message>');
  };
  await withProvider('domeny-tv', fail, async call => {
    await call('compare_domain_prices', { domain: 'harbor.pl' });
  });
  await withProvider('domeny-tv', fail, async call => {
    await call('discover_domain_options', { query: 'harbor', tlds: ['pl'] });
    assert.equal(count, 0);
    for (let i = 0; i < 2; i++) {
      const output = await call('compare_domain_prices', { domain: 'harbor.pl' });
      assert.equal(output.comparison.availabilitySignals[0].status, 'failed');
      assert.doesNotMatch(JSON.stringify(output), /private/);
    }
  }, authorized);
  assert.equal(count, 1);
});

test('Domeny.tv preserves reserved and registered states', async () => {
  await withProvider('domeny-tv', async req => reply('checkDomain',
    '<result>' + ((await req.text()).includes('meadow.pl') ? '9041' : '9076') + '</result>'), async call => {
    for (const [domain, expected] of [['meadow.pl', 'reserved'], ['river.pl', 'registered']]) {
      const { comparison } = await call('compare_domain_prices', { domain });
      assert.equal(comparison.status, expected);
      assert.equal(comparison.consensusAvailable, false);
    }
  }, authorized);
});
