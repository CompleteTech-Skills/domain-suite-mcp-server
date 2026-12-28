import { strict as assert } from 'node:assert';
import net from 'node:net';
import { Duplex } from 'node:stream';
import test from 'node:test';
import { normalizeDomain } from '../src/domain-utils.js';
import { queryTcp } from '../src/providers/eu-registry/tcp.js';
import { eppEnv, mockEpp } from './fixtures/epp/socket.js';
import { mockTcp } from './fixtures/eu-registry/mock.js';
import { withProvider } from './helpers.js';

// Synthetic frames based on the registry specifications and public feed descriptions
// linked per adapter in docs/providers/eu-registry.json. No live replies or credentials.
const wires = [
  ['dns-belgium', 'das.dns.be', 4343, 'DÑS.BE.', 'xn--ds-zja.be',
    '% .be Domain Availability Server 4.0\r\n%% RC=0\r\nDomain: dñs.be\r\nA-label: xn--ds-zja.be\r\nStatus: AVAILABLE\r\n', 'available'],
  ['dns-belgium', 'das.dns.be', 4343, 'sample.be', 'sample.be',
    '%% RC=0\nDomain: sample.be\nStatus: NOT AVAILABLE', 'registered'],
  ['registro-it', 'das.nic.it', 4343, 'sample.it', 'sample.it', 'Domain: sample.it\nStatus: UNASSIGNABLE', 'reserved'],
  ['domreg-lt', 'das.domreg.lt', 4343, 'sample.lt', 'get 1.0 sample.lt',
    '% .lt registry DAS service\nDomain: sample.lt\nStatus: available', 'available'],
  ['dns-lu', 'whois.dns.lu', 4343, 'sample.lu', 'GET 1.0 sample.lu',
    '%% RC=0\nDomainname: sample.lu\nStatus: FREE', 'unknown'],
  ['switch', 'whois.nic.ch', 4343, 'sample.ch', 'sample.ch', '1: Arbitrary localised text.', 'available'],
  ['switch', 'whois.nic.ch', 4343, 'sample.li', 'sample.li', '0: Available', 'unavailable'],
  ['norid-das', 'finger.norid.no', 79, 'sample.no', 'sample.no', 'sample.no is available (0)', 'unknown'],
  ['norid-das', 'finger.norid.no', 79, 'smål.no', 'xn--sml-vla.no',
    'smål.no (xn--sml-vla.no) is delegated (0)', 'registered'],
] as const;

for (const [provider, host, port, domain, query, response, status] of wires) {
  test(provider + ' checks ' + domain + ' and reports ' + status, async () => {
    const calls: unknown[] = [];
    const tcp = mockTcp((target, serverPort, line) => {
      calls.push([target, serverPort, line]);
      return response;
    });
    try {
      await withProvider(provider, async () => { throw new Error('Unexpected HTTP'); }, async call => {
        const { comparison } = await call('compare_domain_prices', { domain });
        assert.deepEqual(calls, [[host, port, query]]);
        assert.equal(comparison.availabilitySignals[0].source, provider);
        assert.equal(comparison.availabilitySignals[0].status, status);
        assert.equal(comparison.consensusAvailable, status === 'unknown' ? null : status === 'available');
        assert.equal(comparison.cheapestQuote, null);
        await call('compare_domain_prices', { domain: 'example.com' });
        assert.equal(calls.length, 1, 'out-of-scope names stay local');
      });
    } finally { tcp.restore(); }
  });
}

test('DAS rejects ambiguous, misattributed or throttled replies and pauses on excessive use', async () => {
  const bad = [
    'Domain: sample.be\nStatus: AVAILABLE',
    '%% RC=0\nDomain: other.be\nStatus: AVAILABLE',
    '%% RC=0\nDomain: sample.be\nStatus: AVAILABLE\nStatus: REGISTERED',
    '%% RC=-2\nDomain: sample.be\nStatus: AVAILABLE\n% untrusted diagnostic',
  ];
  let count = 0;
  const tcp = mockTcp(() => bad[count++]);
  try {
    await withProvider('dns-belgium', async () => new Response(), async call => {
      for (let i = 0; i < bad.length + 1; i++) {
        const { comparison } = await call('compare_domain_prices', { domain: 'sample.be' });
        assert.equal(comparison.consensusAvailable, null);
        assert.equal(comparison.availabilitySignals[0].status, 'failed');
        assert.doesNotMatch(JSON.stringify(comparison), /untrusted diagnostic/);
      }
      assert.equal(count, 4);
    });
  } finally { tcp.restore(); }
});

test('TCP bounds frames, connection lifetime, and per-host quotas', async t => {
  const query = { host: 'fixture.invalid', port: 43, query: 'sample.example', limits: [{ count: 1, seconds: 60 }] };
  const tcp = mockTcp(() => 'A'.repeat(65537));
  try {
    await assert.rejects(queryTcp({ ...query, query: 'bad\r\nextra' }), /Invalid/);
    await assert.rejects(queryTcp(query), /failed/);
    await assert.rejects(queryTcp(query), /limit/);
    assert.equal(tcp.callCount(), 1);
  } finally { tcp.restore(); }
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const socket = new Duplex({ read() {} });
  t.mock.method(net, 'createConnection', () => socket);
  const lookup = queryTcp({ ...query, host: 'timeout.invalid' });
  t.mock.timers.tick(5001);
  await assert.rejects(lookup, /failed/);
  assert.equal(socket.destroyed, true);
});

test('Punktum dk submits U-label, authenticates, distinguishes waiting-list and invalid responses', async () => {
  const requests: Request[] = [];
  const domain = 'sikkerpånettet.dk';
  const inputs = [
    { domain, domain_status: 'available' },
    { domain: 'another.dk', domain_status: 'available' },
    { domain, domain_status: 'available-on-waiting-list' },
  ];
  await withProvider('punktum-das', async req => {
    requests.push(req);
    return Response.json({ status: 200, message: 'OK', ...inputs.shift() });
  }, async call => {
    for (const status of ['available', 'failed', 'restricted']) {
      const { comparison } = await call('compare_domain_prices', { domain: normalizeDomain(domain) });
      assert.equal(comparison.availabilitySignals[0].source, 'punktum-das');
      assert.equal(comparison.availabilitySignals[0].status, status);
    }
    assert.equal(requests.length, 3);
    assert.equal(requests[0].url, 'https://das.dk-hostmaster.dk/domain/is_available/sikkerp%C3%A5nettet.dk');
    assert.equal(requests[0].method, 'GET');
    assert.equal(requests[0].headers.get('authorization'),
      'Basic ' + Buffer.from(process.env.PUNKTUM_DAS_USER + ':' + process.env.PUNKTUM_DAS_PASSWORD).toString('base64'));
    assert.equal(requests[0].headers.get('accept'), 'application/json; charset=utf-8');
  });
});

test('Internetstiftelsen Free handles exact .se and .nu names and rejects cross-name replies', async () => {
  const urls: string[] = [];
  const replies = ['free', 'occupied sample.nu', 'free different.se'];
  await withProvider('internetstiftelsen', async req => {
    urls.push(req.url);
    return new Response(replies.shift());
  }, async call => {
    for (const [domain, status] of [['sample.se', 'available'], ['sample.nu', 'registered'], ['other.se', 'failed']]) {
      const { comparison } = await call('compare_domain_prices', { domain });
      assert.equal(comparison.availabilitySignals[0].source, 'internetstiftelsen');
      assert.equal(comparison.availabilitySignals[0].status, status);
    }
    assert.deepEqual(urls, ['http://free.iis.se/free?q=sample.se', 'http://free.iis.nu/free?q=sample.nu',
      'http://free.iis.se/free?q=other.se']);
  });
});

for (const [provider, tld, url] of [
  ['internetstiftelsen', 'se', 'https://data.internetstiftelsen.se/bardate_domains.txt'],
  ['internetstiftelsen', 'nu', 'https://data.internetstiftelsen.se/bardate_domains_nu.txt'],
  ['nask-deleted', 'pl', 'https://www.dns.pl/deleted_domains.txt'],
]) {
  test(provider + ' suggests from public .' + tld + ' release list without asserting availability', async () => {
    const urls: string[] = [];
    await withProvider(provider, async req => {
      urls.push(req.url);
      if (req.url === url) return new Response('other.org\n2026-12-27\tSampleDesk.' + tld + '\n');
      return new Response('occupied');
    }, async call => {
      const { results } = await call('discover_domain_options', {
        query: 'sample', tlds: [tld], maxResults: 20, includeUnavailable: true,
      });
      assert.ok(urls.includes(url));
      const candidate = results.find((item: { domain: string }) => item.domain === 'sampledesk.' + tld);
      assert.ok(candidate?.suggestedBy.includes(provider));
      assert.equal(candidate.availability, null);
      assert.deepEqual(urls, [url], 'no plaintext traffic for generated names');
    });
  });
}

test('ISNIC requires an affirmative DAC payload and never treats a generic RDAP miss as available', async () => {
  const urls: string[] = [];
  const inputs = [
    Response.json({ errorCode: 404 }, { status: 404 }),
    Response.json({ errorCode: 404, description: ['available'] }, { status: 404 }),
    Response.json({ rdapConformance: ['rdap_level_0', 'isnic_dac_0'], objectClassName: 'domain',
      ldhName: 'sample.is', status: ['active'] }),
  ];
  await withProvider('isnic-dac', async req => {
    urls.push(req.url);
    return inputs.shift()!;
  }, async call => {
    for (const status of ['failed', 'available', 'unavailable']) {
      const { comparison } = await call('compare_domain_prices', { domain: 'sample.is' });
      assert.equal(comparison.availabilitySignals[0].source, 'isnic-dac');
      assert.equal(comparison.availabilitySignals[0].status, status);
      assert.equal(comparison.consensusAvailable, status === 'failed' ? null : status === 'available');
    }
    assert.deepEqual(urls, Array(3).fill('https://rdap.isnic.is/rdap/dac/sample.is'));
  });
});

test('Adcelero uses one public snapshot for local matching and credits the NASK upstream', async () => {
  const urls: string[] = [];
  await withProvider('adcelero', async req => {
    urls.push(req.url);
    return Response.json({ success: true, deleteDate: '2026-12-27', count: 2,
      domains: [{ domain: 'sampledesk.pl', score: 125 }, { domain: 'sampledesk.edu.pl', score: 83 }] });
  }, async call => {
    for (const query of ['sample', 'desk']) {
      const result = await call('discover_domain_options', { query, tlds: ['pl'], maxResults: 20 });
      const suggested = result.results.filter((item: { suggestedBy: string[] }) => item.suggestedBy.includes('adcelero'));
      assert.equal(suggested.length, 1);
      assert.equal(suggested[0].domain, 'sampledesk.pl');
      assert.equal(suggested[0].availability, null);
      assert.equal(result.providerStatuses[0].upstream, 'nask');
    }
    assert.deepEqual(urls, ['https://adcelero.pl/api/perelki?category=all']);
  });
});

for (const [id, domain, host, status] of [
  ['cznic-rdap', 'sample.cz', 'rdap.nic.cz', 'registered'],
  ['switch-rdap', 'sample.ch', 'rdap.nic.ch', 'unavailable'],
  ['nask-rdap', 'sample.pl', 'rdap.dns.pl', 'reserved'],
]) {
  test(id + ' uses the documented unbootstrapped service and treats a miss as inconclusive', async () => {
    const requests: Request[] = [];
    await withProvider(id, async req => {
      requests.push(req);
      if (req.method === 'HEAD') return new Response(null, { status: requests.length === 1 ? 200 : 404 });
      if (requests.length > 1) return Response.json({ errorCode: 404 }, { status: 404 });
      return Response.json({ objectClassName: 'domain', ldhName: domain,
        ...(id === 'nask-rdap' ? { rdapConformance: ['rdap_level_0', 'nask0'], nask0_state: 'reserved' } : {}) });
    }, async call => {
      for (const expected of [status, 'unknown']) {
        const { comparison } = await call('compare_domain_prices', { domain });
        assert.equal(comparison.availabilitySignals[0].source, id);
        assert.equal(comparison.availabilitySignals[0].status, expected);
        assert.equal(comparison.availabilitySignals[0].evidence, 'rdap');
        assert.equal(comparison.consensusAvailable, expected === 'unknown' ? null : false);
      }
      assert.equal(requests[0].url, 'https://' + host + '/domain/' + domain);
      assert.equal(requests[0].method, id === 'switch-rdap' ? 'HEAD' : 'GET');
    });
  });
}

test('public .lu WHOIS retains only status, suppresses bulk requests and observes cooldown', async () => {
  const calls: unknown[] = [];
  const tcp = mockTcp((host, port, query) => {
    calls.push([host, port, query]);
    return 'domainname: sample.lu\r\ndomaintype: ACTIVE\r\norg-name: fixture-sensitive\r\n';
  });
  try {
    await withProvider('dns-lu-whois', async () => new Response(), async call => {
      await call('assess_domain_candidates', { query: 'sample', domains: ['first.lu', 'second.lu'] });
      const { comparison } = await call('compare_domain_prices', { domain: 'sample.lu' });
      assert.equal(comparison.availabilitySignals[0].source, 'dns-lu-whois');
      assert.equal(comparison.availabilitySignals[0].evidence, 'whois');
      assert.equal(comparison.availabilitySignals[0].status, 'registered');
      assert.doesNotMatch(JSON.stringify(comparison), /fixture-sensitive/);
      await call('compare_domain_prices', { domain: 'other.lu' });
      assert.deepEqual(calls, [['whois.dns.lu', 43, 'sample.lu']]);
    });
  } finally { tcp.restore(); }
});

for (const [id, zone, host, port] of [
  ['epp-dns-lu', 'lu', 'epp.dns.lu', 1702],
  ['epp-sk-nic', 'sk', 'epp.sk-nic.sk', 700],
] as const) {
  test(id + ' checks a batch using the registry TLS service and matches reordered names', async () => {
    const names = ['sample', 'reserved', 'omitted'].map(label => label + '.' + zone);
    const wire = mockEpp(names[0], names[1]);
    try {
      await withProvider(id, async () => { throw new Error('Unexpected HTTP'); }, async call => {
        const { ranking } = await call('assess_domain_candidates', { domains: names, query: 'sample' });
        for (const [i, expected] of ['available', 'reserved', 'failed'].entries()) {
          const result = ranking.find((row: { domain: string }) => row.domain === names[i]);
          assert.equal(result.availabilitySignals[0].source, id);
          assert.equal(result.availabilitySignals[0].status, expected);
        }
        assert.equal(wire.connections.length, 1);
        assert.equal(wire.connections[0].host, host);
        assert.equal(wire.connections[0].port, port);
        assert.equal(wire.connections[0].rejectUnauthorized, true);
        assert.match(wire.frames[0], /<login>/);
        for (const name of names) assert.ok(wire.frames[1].includes('<domain:name>' + name + '</domain:name>'));
        assert.match(wire.frames[2], /<logout\/>/);
        assert.ok(wire.sockets[0].destroyed);
      }, eppEnv(id, zone));
    } finally { wire.restore(); }
  });
}

// Synthetic EPP messages from Registro .it v4.0 sections 4.2.1 and 7,
// with session handling from CNR TR Server EPP section 7.1.
test('Registro .it isolates HTTP EPP sessions and always attempts logout after a bad check', async () => {
  for (const malformed of [false, true]) {
    const messages: { url: string; method: string; cookie: string | null; body: string }[] = [];
    await withProvider('epp-registro-it', async req => {
      const body = await req.text();
      messages.push({ url: req.url, method: req.method, cookie: req.headers.get('cookie'), body });
      const login = body.includes('<login>');
      const logout = body.includes('<logout/>');
      const transaction = body.match(/<clTRID>(.+?)<\/clTRID>/u)?.[1];
      const headers = new Headers({ 'Content-Type': 'text/xml' });
      if (login) {
        headers.append('Set-Cookie', 'JSESSIONID=synthetic; Secure; Path=/');
        headers.append('Set-Cookie', 'irrelevant=untrusted; Path=/');
      }
      const check = login || logout ? '' : '<resData><domain:chkData xmlns:domain="urn:ietf:params:xml:ns:domain-1.0">' +
        '<domain:cd><domain:name avail="false">example.it</domain:name>' +
        '<domain:reason>Domain is registered</domain:reason></domain:cd>' +
        '<domain:cd><domain:name avail="true">sample.it</domain:name></domain:cd>' +
        '</domain:chkData></resData>';
      if (check && malformed) return new Response('<!DOCTYPE epp><untrusted>');
      return new Response('<epp xmlns="urn:ietf:params:xml:ns:epp-1.0"><response>' +
        '<result code="' + (logout ? '1500' : '1000') + '"/>' + check +
        '<trID><clTRID>' + transaction + '</clTRID></trID></response></epp>', { headers });
    }, async call => {
      const domains = ['sample.it', 'example.it', 'omitted.it'];
      const { ranking } = await call('assess_domain_candidates', { domains, query: 'sample' });
      assert.equal(messages.length, 3);
      assert.ok(messages.every(m => m.url === 'https://epp.nic.it/' && m.method === 'POST'));
      assert.deepEqual(messages.map(m => m.cookie), [null, 'JSESSIONID=synthetic', 'JSESSIONID=synthetic']);
      assert.match(messages[0].body, /<login>.*<pw>synthetic&amp;secret<\/pw>/u);
      assert.match(messages[1].body, /<check><domain:check/u);
      assert.match(messages[2].body, /<logout\/>/u);
      assert.doesNotMatch(JSON.stringify(ranking), /synthetic|untrusted/u);
      for (const [index, expected] of ['available', 'registered', 'failed'].entries()) {
        const signal = ranking.find((row: { domain: string }) => row.domain === domains[index]).availabilitySignals[0];
        assert.equal(signal.source, 'epp-registro-it');
        assert.equal(signal.status, malformed ? 'failed' : expected);
      }
    }, { EPP_REGISTRO_IT_PASSWORD: 'synthetic&secret' });
  }
});
