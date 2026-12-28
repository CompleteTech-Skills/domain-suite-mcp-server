import test from 'node:test';
import assert from 'node:assert/strict';
import { eppEnv, mockEpp } from './fixtures/epp/socket.js';
import { withProvider } from './helpers.js';

// Synthetic public-tier v1 /domain/check fields from https://vnwho.com/docs.
// No WHOIS contact details, issued credentials or live responses are used.
test('VNWHO anonymous check stays inconclusive and never leaks a partner key', async () => {
  const requests: Request[] = [];
  await withProvider('vnwho', req => {
    requests.push(req);
    return Response.json({ available: true, premium: true });
  }, async call => {
    const { comparison } = await call('compare_domain_prices', { domain: 'Sample.COM.VN.' });
    const [signal] = comparison.availabilitySignals;
    assert.equal(signal.source, 'vnwho');
    assert.equal(signal.upstream, 'vnwho');
    assert.equal(signal.status, 'premium');
    assert.equal(signal.evidence, 'whois');
    assert.equal(comparison.consensusAvailable, null);
    assert.equal(comparison.quotes.length, 0);
    assert.equal(requests[0].method, 'GET');
    assert.equal(requests[0].url, 'https://api.vnwho.com/api/v1/domain/check?domain=sample.com.vn');
    assert.equal(requests[0].headers.has('X-API-Key'), false);
    assert.equal(requests[0].headers.has('authorization'), false);
  }, { VNWHO_KEY: 'fixture' });
});

test('VNWHO rejects invalid flags, mismatches, throttle retries and diagnostics', async () => {
  let count = 0;
  await withProvider('vnwho', () => {
    switch (++count) {
      case 1: return Response.json({ available: 'true', premium: false });
      case 2: return Response.json({ domain: 'different.vn', available: true, premium: false });
      case 3: return Response.json({ available: false, premium: false });
      default: return new Response('sensitive fixture diagnostic', { status: 429, headers: { 'Retry-After': '60' } });
    }
  }, async call => {
    for (const status of ['failed', 'failed', 'unavailable', 'failed', 'failed']) {
      const res = await call('compare_domain_prices', { domain: 'sample.vn' });
      assert.equal(res.comparison.availabilitySignals[0].status, status);
      assert.doesNotMatch(JSON.stringify(res), /sensitive fixture/);
      if (count === 4) assert.equal(res.coverage.issues[0].httpStatus, 429);
    }
    assert.equal(count, 4);
  });
});

// RFC 5731 and 8748 fixture. Nominet's gTLD EPP guide maps “Reserved A”
// to a cross-TLD reservation. See docs/providers/hosts-jn3.json for sources.
test('NRS reseller credentials, zone pins, fee attribution and cross-TLD reservation', async () => {
  const id = 'epp-nominet-nrs';
  const fee = 'urn:ietf:params:xml:ns:epp:fee-1.0';
  const wire = mockEpp('sample.wales', 'held.wales', {
    extensions: [fee], reason: 'Reserved A',
    extensionData: `<f:chkData xmlns:f="${fee}"><f:currency>GBP</f:currency><f:cd avail="1">
      <f:objID>sample.wales</f:objID><f:command name="create">
      <f:period unit="y">1</f:period><f:fee>12.34</f:fee></f:command></f:cd></f:chkData>`,
  });
  try {
    await withProvider(id, () => { throw new Error('Unexpected HTTP'); }, async call => {
      const { ranking } = await call('assess_domain_candidates', {
        query: 'sample', domains: ['sample.wales', 'held.wales', 'absent.wales', 'sample.cymru'],
      });
      const row = (name: string) => ranking.find((item: { domain: string }) => item.domain === name);
      assert.equal(row('sample.wales').availabilitySignals[0].source, id);
      assert.equal(row('sample.wales').availabilitySignals[0].upstream, 'nominet');
      assert.equal(row('sample.wales').consensusAvailable, true);
      assert.equal(row('sample.wales').quotes[0].registrar, id);
      assert.equal(row('sample.wales').quotes[0].currency, 'GBP');
      assert.equal(row('sample.wales').quotes[0].registrationCost, 12.34);
      assert.equal(row('held.wales').status, 'reserved');
      assert.equal(row('absent.wales').status, 'failed');
      assert.equal(row('sample.cymru').status, 'unsupported');
      assert.equal(wire.connections.length, 1);
      assert.equal(wire.connections[0].host, 'wales.epp.nominet.uk');
      assert.equal(wire.connections[0].port, 700);
      assert.ok(wire.connections[0].cert && wire.connections[0].key);
      assert.match(wire.frames[0], /<clID>nrs-fixture<\/clID>/);
      assert.match(wire.frames[1], /<domain:check/);
      assert.doesNotMatch(wire.frames[1], /cymru/);
      assert.match(wire.frames[2], /<logout\/>/);
      assert.doesNotMatch(JSON.stringify(ranking), /synthetic|untrusted diagnostic/);
    }, { ...eppEnv(id, 'wales'), EPP_NOMINET_NRS_ID: 'nrs-fixture', EPP_NOMINET_DRAGON_ID: 'separate-account' });
  } finally { wire.restore(); }
});
