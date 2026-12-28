import assert from 'node:assert/strict';
import https from 'node:https';
import { PassThrough, Readable } from 'node:stream';
import test from 'node:test';
import { mockTcp } from './fixtures/eu-registry/mock.js';
import { withProvider } from './helpers.js';

// Synthetic RFC 3912 replies from TCI .ru/.рф manual §§2.2.1–2 and .su v2 §§3.1.2–3.
// See docs/providers/repeat-roots.json for the field tables and usage agreements.
for (const [id, domain, wire, frame, status] of [
  ['tcinet', 'Sample.ru.', 'sample.ru', 'domain: SAMPLE.RU\r\nstate: REGISTERED, DELEGATED, VERIFIED', 'registered'],
  ['tcinet', 'пример.рф', 'xn--e1afmkfd.xn--p1ai', 'domain: ПРИМЕР.РФ\nstate: REGISTERED, NOT DELEGATED', 'registered'],
  ['tcinet', 'sample.ru', 'sample.ru', 'domain: OTHER.RU\nstate: REGISTERED', 'failed'],
  ['tcinet', 'sample.ru', 'sample.ru', 'domain: SAMPLE.RU\nstate: REGISTERED\nstate: pendingDelete', 'failed'],
  ['tcinet', 'sample.ru', 'sample.ru', 'blocking: Domain can not be registered', 'restricted'],
  ['tcinet-su', 'sample.su', 'sample.su', 'domain: SAMPLE.SU\nstate: REGISTERED, NOT DELEGATED', 'registered'],
  ['tcinet-su', 'sample.su', 'sample.su', 'domain: SAMPLE.SU\nstate: pendingDelete', 'unavailable'],
  ['tcinet-su', 'sample.su', 'sample.su', '% No entries found for the selected source(s)', 'unknown'],
  ['tcinet-su', 'sample.su', 'sample.su', 'stop-list: Domain can not be registered', 'restricted'],
  ['tcinet-su', 'sample.su', 'sample.su', 'domain: SAMPLE.SU\nstate: REGISTERED\nstop-list: Domain can not be registered', 'failed'],
] as const) {
  test(id + ' reports ' + status + ' for ' + domain, async () => {
    const calls: unknown[] = [];
    const tcp = mockTcp((host, port, line) => {
      calls.push([host, port, line]);
      return frame + '\r\n% untrusted private content\r\n';
    });
    try {
      await withProvider(id, async () => { throw new Error('Unexpected HTTP'); }, async call => {
        const { comparison } = await call('compare_domain_prices', { domain });
        const [signal] = comparison.availabilitySignals;
        assert.equal(signal.source, id);
        assert.equal(signal.upstream, 'tcinet');
        assert.equal(signal.evidence, 'whois');
        assert.equal(signal.status, status);
        assert.notEqual(comparison.consensusAvailable, true);
        assert.doesNotMatch(JSON.stringify(comparison), /private content/u);
        await call('compare_domain_prices', { domain });
        assert.deepEqual(calls, [[id === 'tcinet' ? 'whois.tcinet.ru' : 'whois.registry.tcinet.ru', 43, wire]]);
      });
    } finally { tcp.restore(); }
  });
}

test('TCI blocks cross-registry names, bulk checks and unapproved registrar calls before connecting', async () => {
  const tcp = mockTcp(() => 'unexpected');
  try {
    await withProvider('tcinet', async () => new Response(), async call => {
      await call('compare_domain_prices', { domain: 'sample.su' });
      await call('assess_domain_candidates', { query: 'sample', domains: ['sample.ru', 'other.ru'] });
    });
    await withProvider('tcinet-su', async () => new Response(), async call => {
      await call('compare_domain_prices', { domain: 'sample.su' });
    }, { DOMAIN_METERED_PROVIDERS: undefined });
    assert.equal(tcp.callCount(), 0);
  } finally { tcp.restore(); }
});

// Synthetic payloads for "Check Domain Availability" at https://registry.co.ug/docs/v2/
test('Uganda Online V2 checks pairs, matches by name, and pauses on Retry-After', async t => {
  const checks = [
    [{ domain: 'OTHER.UG.', available: 0 }, { domain: 'sample.co.ug', available: 1 }],
    [{ domain: 'other.ug', available: 1 }, { domain: 'unexpected.ug', available: 1 }],
    [{ domain: 'other.ug', available: '0' }, { domain: 'sample.co.ug', available: true }],
  ];
  const calls: { url: string; options: https.RequestOptions; body: string }[] = [];
  t.mock.method(https, 'request', (url: string, options: https.RequestOptions, send: (res: Readable) => void) => {
    const req = new PassThrough();
    const call = { url, options, body: '' };
    calls.push(call);
    req.on('data', chunk => { call.body += chunk; });
    req.once('finish', () => {
      const data = checks.shift();
      send(Object.assign(Readable.from([JSON.stringify({ status: 'success', data })]), {
        statusCode: data ? 200 : 429, headers: data ? {} : { 'retry-after': '60' },
      }));
    });
    return req;
  });
  const domains = ['sample.co.ug', 'other.ug'];
  await withProvider('registry-ug', async () => { throw new Error('Unexpected fetch'); }, async call => {
    const unsupported = await call('compare_domain_prices', { domain: 'sample.org' });
    assert.equal(unsupported.comparison.status, 'unsupported');
    assert.equal(calls.length, 0);
    for (const expected of [['available', 'unavailable'], ['failed', 'available'], ['failed', 'failed'],
      ['failed', 'failed'], ['failed', 'failed']]) {
      const { ranking } = await call('assess_domain_candidates', { domains, query: 'sample' });
      for (const candidate of ranking) {
        const [signal] = candidate.availabilitySignals;
        assert.equal(signal.source, 'registry-ug');
        assert.equal(signal.upstream, 'registry-ug');
        assert.equal(signal.status, expected[domains.indexOf(candidate.domain)]);
        assert.equal(signal.available, signal.status === 'failed' ? null : signal.status === 'available');
      }
      assert.equal(ranking.length, 2);
    }
  });
  assert.equal(calls.length, 4);
  for (const { url, options, body } of calls) {
    assert.equal(url, 'https://new.registry.co.ug/api/v2/domains/check-availability');
    assert.equal(options.method, 'GET');
    assert.doesNotMatch(JSON.stringify(options.headers), /authorization/i);
    assert.deepEqual(JSON.parse(body), { domains: domains.map(name => ({ name })) });
  }
});
