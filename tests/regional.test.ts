// Synthetic protocol frames from the first-party examples in docs/providers/regional.json.
// These tests stub the network transports, including the complete IsAvail cookie exchange.
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import { EventEmitter } from 'node:events';
import { mock, test } from 'node:test';
import { withProvider } from './helpers.js';
import { mockTcp } from './fixtures/eu-registry/mock.js';

const offline = async () => { throw new Error('Unexpected HTTP'); };

test('disabled registries cannot open sockets or download feeds', async () => {
  let traffic = 0;
  const tcp = mockTcp(() => { traffic++; return 'Available'; });
  const udp = mock.method(dgram, 'createSocket', () => { traffic++; throw new Error('Unexpected datagram'); });
  try {
    await withProvider('auda', async () => {
      traffic++;
      return new Response();
    }, async call => {
      for (const [id, domain] of [['auda', 'sample.au'], ['registro-br', 'sample.com.br']]) {
        const { comparison } = await call('compare_domain_prices', { domain, providers: [id] });
        assert.equal(comparison.consensusAvailable, null);
      }
      await call('search_domain_listings', { query: 'sample', tlds: ['com.au'] });
      await call('discover_domain_options', { query: 'sample', tlds: ['cl'], providers: ['nic-chile'] });
      assert.equal(traffic, 0);
    }, { DOMAIN_PROVIDERS: 'rdap' });
  } finally {
    tcp.restore();
    udp.mock.restore();
  }
});

test('NIC Chile treats the deletion list as suggestions only without sending the brief', async () => {
  const requests: string[] = [];
  await withProvider('nic-chile', async req => {
    requests.push(req.url);
    return new Response('Fecha Consulta: 2026-12-27 14:00:00\nsamplea.cl\nsamplea.com\ninvalid/sample.cl\nother.cl\n');
  }, async call => {
    const { results } = await call('discover_domain_options', {
      query: 'sample', tlds: ['cl'], maxBaseNames: 3, maxResults: 5, includeUnavailable: true,
    });
    const row = results.find((item: any) => item.domain === 'samplea.cl');
    assert.ok(row.suggestedBy.includes('nic-chile'));
    assert.equal(row.availability, null);
  });
  assert.deepEqual(requests, ['https://www.nic.cl/registry/Eliminados.do?t=1s&f=txt']);
});

test('MYNIC matches only a domain RDAP object', async () => {
  const requests: string[] = [];
  await withProvider('mynic', async req => {
    requests.push(req.url);
    return Response.json({ objectClassName: 'domain', ldhName: 'SAMPLE.MY' });
  }, async call => {
    const { comparison } = await call('compare_domain_prices', { domain: 'sample.my' });
    assert.equal(comparison.availabilitySignals[0].source, 'mynic');
    assert.equal(comparison.availabilitySignals[0].status, 'registered');
    assert.equal(comparison.consensusAvailable, false);
  });
  assert.deepEqual(requests, ['https://rdap.mynic.my/rdap/domain/sample.my']);
});

test('KazNIC uses the documented non-bootstrap RDAP endpoint and treats absence as inconclusive', async () => {
  const requests: string[] = [];
  await withProvider('kaznic', async req => {
    requests.push(req.url);
    return Response.json({ errorCode: 404 }, { status: 404 });
  }, async call => {
    const { comparison } = await call('compare_domain_prices', { domain: 'sample.kz' });
    assert.equal(comparison.availabilitySignals[0].source, 'kaznic');
    assert.equal(comparison.availabilitySignals[0].status, 'unknown');
    assert.equal(comparison.consensusAvailable, null);
  });
  assert.deepEqual(requests, ['https://rdap.nic.kz/domain/sample.kz']);
});

test('auDA and aeDA accept only complete registry tokens on their pinned TCP hosts', async () => {
  const observed: string[] = [];
  const tcp = mockTcp((host, port, query) => {
    observed.push(`${host}:${port} ${query}`);
    if (query === 'sample.ae') return 'Available';
    if (query === 'sample.com.au') return 'Not Available\r\n';
    if (query === 'held.au') return 'Priority Hold';
    if (query === 'reserved.au') return 'Reserved by Registry';
    return 'Available: try again later';
  });
  try {
    for (const [provider, domain, expected] of [
      ['aeda', 'sample.ae', 'available'], ['auda', 'sample.com.au', 'unavailable'],
      ['auda', 'held.au', 'restricted'], ['auda', 'reserved.au', 'reserved'],
      ['auda', 'other.au', 'failed'], ['auda', 'sample.com', 'unsupported'],
    ]) {
      await withProvider(provider, offline, async call => {
        const { comparison } = await call('compare_domain_prices', { domain });
        const signal = comparison.availabilitySignals[0];
        assert.equal(signal.source, provider);
        assert.equal(signal.status, expected);
        if (expected === 'available') assert.equal(comparison.consensusAvailable, true);
      });
    }
    assert.equal(observed[0], 'whois-check.aeda.net.ae:43 sample.ae');
    assert.equal(observed[1], 'domaincheck.auda.org.au:43 sample.com.au');
    assert.equal(observed.length, 5);
  } finally {
    tcp.restore();
  }
});

test('auDA drop reports retain future purge eligibility apart from registrations', async () => {
  const requests: string[] = [];
  await withProvider('auda', async req => {
    requests.push(req.url);
    const deleted = req.url.includes('deleted');
    return new Response([
      'Date,Eligible Purge Time,Domain Name' + (deleted ? ',Delete Type' : ''),
      '2000-01-01,01:30:00,samplestale.com.au',
      '2099-01-01,01:30:00,sample.org.au',
      '2099-01-01,01:30:00,nope.com.au',
      deleted ? '2099-01-01,03:30:00,sampletwo.com.au,Policy Delete' :
        '2099-01-01,03:30:00,sample.com.au',
    ].join('\r\n'));
  }, async call => {
    const response = await call('search_domain_listings', { query: 'sample', tlds: ['com.au'], limit: 5 });
    assert.deepEqual(response.listings.map((entry: any) => [entry.provider, entry.domain]).sort(),
      [['auda', 'sample.com.au'], ['auda', 'sampletwo.com.au']]);
  });
  assert.deepEqual(requests, ['expired', 'deleted'].map(type =>
    `https://droplist.cctld.au/drop-list-domains-${type}-latest.csv`));
});

test('a broken auDA report cannot suppress the second report or leak its contents', async () => {
  await withProvider('auda', async req => req.url.includes('expired')
    ? new Response('untrusted fixture')
    : new Response('Date,Eligible Purge Time,Domain Name,Delete Type\n2099-01-01,01:30:00,sample.au,Policy Delete'),
  async call => {
    const report = await call('search_domain_listings', { query: 'sample', tlds: ['au'] });
    assert.equal(report.listings[0].domain, 'sample.au');
    assert.equal(report.coverage.partial, true);
    assert.doesNotMatch(JSON.stringify(report), /untrusted fixture/);
  });
});

test('ZARC publishes only matched WHOIS registration evidence', async () => {
  const requests: string[] = [];
  const tcp = mockTcp((host, port, query) => {
    requests.push(`${host}:${port} ${query}`);
    return 'Domain Name: SAMPLE.CO.ZA\r\nDomain Status: ok\r\nRegistrant Name: withheld fixture\r\n';
  });
  try {
    await withProvider('zarc', offline, async call => {
      const { comparison } = await call('compare_domain_prices', { domain: 'sample.co.za' });
      assert.equal(comparison.availabilitySignals[0].source, 'zarc');
      assert.equal(comparison.availabilitySignals[0].status, 'registered');
      assert.doesNotMatch(JSON.stringify(comparison), /withheld fixture/);
    });
    assert.deepEqual(requests, ['coza-whois.registry.net.za:43 sample.co.za']);
  } finally {
    tcp.restore();
  }
});

test('US, NZ and JP query only individual names and suppress unrelated registrations', async () => {
  const requests: string[] = [];
  const tcp = mockTcp((host, port, query) => {
    requests.push(`${host}:${port} ${query}`);
    if (query === 'sample.co.jp/e') return 'a. [Domain Name] SAMPLE.CO.JP\r\np. [Status] Connected (2027/12/31)\r\n';
    if (query === 'none.jp/e') return 'No match!!';
    if (query === 'other.us') return 'Domain Name: UNRELATED.US\r\nDomain Status: ok';
    return `Domain Name: ${query}\r\nDomain Status: ok\r\n`;
  });
  try {
    for (const [id, domain, status] of [
      ['ustld', 'sample.us', 'registered'], ['ustld', 'other.us', 'unknown'],
      ['internetnz-whois', 'sample.nz', 'registered'],
      ['jprs', 'sample.co.jp', 'registered'], ['jprs', 'none.jp', 'unknown'],
    ]) {
      await withProvider(id, offline, async call => {
        const { comparison } = await call('compare_domain_prices', { domain });
        assert.equal(comparison.availabilitySignals[0].source, id);
        assert.equal(comparison.availabilitySignals[0].status, status);
      });
    }
    assert.deepEqual(requests, [
      'whois.nic.us:43 sample.us', 'whois.nic.us:43 other.us', 'whois.irs.net.nz:43 sample.nz',
      'whois.jprs.jp:43 sample.co.jp/e', 'whois.jprs.jp:43 none.jp/e',
    ]);
  } finally {
    tcp.restore();
  }
});

test('KISA uses the registered domain endpoint and discards contact records', async () => {
  let endpoint = '';
  let correctAuth = false;
  await withProvider('kisa', async req => {
    const url = new URL(req.url);
    correctAuth = url.searchParams.get('serviceKey') === process.env.KISA_DATA_SERVICE_KEY;
    url.searchParams.delete('serviceKey');
    endpoint = url.href;
    return new Response('<whois><result_code>10000</result_code><domain><name>sample.kr</name>' +
      '<regDate>2024. 04. 12.</regDate><regName>withheld fixture</regName></domain></whois>');
  }, async call => {
    const { comparison } = await call('compare_domain_prices', { domain: 'sample.kr' });
    assert.equal(comparison.availabilitySignals[0].source, 'kisa');
    assert.equal(comparison.availabilitySignals[0].status, 'registered');
    assert.doesNotMatch(JSON.stringify(comparison), /withheld fixture/);
  });
  assert.equal(correctAuth, true);
  assert.equal(endpoint, 'https://apis.data.go.kr/B551505/whois/domain_name?query=sample.kr&answer=xml');
});

test('InternetNZ supports reordered multi-level checks and flags omissions and conditional names', async () => {
  const requests: string[] = [];
  await withProvider('internetnz', async req => {
    requests.push(req.url);
    return Response.json([
      { domain: 'second', results: [{ domainName: 'second.nz', statuses: ['REGISTERED'] }] },
      { domain: 'first', results: [
        { domainName: 'FIRST.CO.NZ.', statuses: ['AVAILABLE', 'PREMIUM'] },
        { domainName: 'first.nz', statuses: ['AVAILABLE', 'BLOCKED'] },
        { domainName: 'first.org.nz', statuses: ['AVAILABLE'] },
        { domainName: 'bad@.nz', statuses: ['AVAILABLE'] },
      ] },
    ]);
  }, async call => {
    const { ranking } = await call('assess_domain_candidates', {
      query: 'sample', domains: ['first.nz', 'first.co.nz', 'second.nz', 'missing.nz'],
    });
    const statuses = Object.fromEntries(ranking.map((row: any) => {
      const signal = row.availabilitySignals[0];
      assert.equal(signal.source, 'internetnz');
      return [row.domain, signal.status];
    }));
    assert.deepEqual(statuses, {
      'first.nz': 'unknown', 'first.co.nz': 'premium', 'second.nz': 'registered', 'missing.nz': 'failed',
    });
  });
  assert.deepEqual(requests, ['https://api.irs.net.nz/api/domains/validate?domains=first.nz&domains=second.nz&domains=missing.nz']);
});

test('InternetNZ suggestions are independently verified and droplist filtering stays local', async () => {
  const requests: string[] = [];
  await withProvider('internetnz', async req => {
    const url = new URL(req.url);
    requests.push(url.pathname);
    if (url.pathname === '/api/tbr/session') {
      const releaseDate = url.searchParams.get('datetime')!.replaceAll('/', '-').replace(' ', 'T') + '.000Z';
      return Response.json({ releaseDate, numberOfDomainNames: 3,
        domainNames: ['sample.nz', 'sample.net.nz', 'other.nz'] });
    }
    return Response.json(url.searchParams.getAll('domains').map(domain => {
      const label = domain.split('.')[0];
      return { domain: label, results: ['nz', 'net.nz'].map(tld => ({
        domainName: label + '.' + tld, statuses: ['AVAILABLE'],
      })) };
    }));
  }, async call => {
    const { results } = await call('discover_domain_options', {
      query: 'sample', tlds: ['net.nz'], maxBaseNames: 3, maxResults: 5, includeUnavailable: true,
    });
    const suggested = results.find((r: any) => r.domain === 'sample.net.nz');
    assert.ok(suggested.suggestedBy.includes('internetnz'));
    assert.equal(suggested.availability, true);
    assert.equal(suggested.availabilitySignals[0].source, 'internetnz');
    const { listings } = await call('search_domain_listings', { query: 'sample', tlds: ['nz'], limit: 3 });
    assert.equal(listings.length, 1);
    assert.equal(listings[0].provider, 'internetnz');
    assert.equal(listings[0].domain, 'sample.nz');
  });
  assert.ok(requests.filter(path => path === '/api/domains/validate').length >= 2);
  assert.equal(requests.at(-1), '/api/tbr/session');
});

test('.kiwi premium flag alone cannot confirm availability', async () => {
  const requests: string[] = [];
  await withProvider('dotkiwi', async req => {
    requests.push(req.url);
    return Response.json({ domainName: 'sample.kiwi', statuses: ['PREMIUM'] });
  }, async call => {
    const { comparison } = await call('compare_domain_prices', { domain: 'sample.kiwi' });
    assert.equal(comparison.availabilitySignals[0].source, 'dotkiwi');
    assert.equal(comparison.availabilitySignals[0].status, 'unknown');
    assert.equal(comparison.consensusAvailable, null);
  });
  assert.deepEqual(requests, ['https://api.kiwi.fury.ca/api/domain/validate?domain=sample.kiwi']);
});

test('IsAvail validates request ID, returned name, and suggested suffixes and closes every socket', async () => {
  const requests: string[][] = [];
  const connections: string[] = [];
  let closes = 0;
  class Datagram extends EventEmitter {
    connect(port: number, host: string, callback: () => void) {
      connections.push(host + ':' + port);
      callback();
    }
    send(packet: Buffer) {
      const fields = packet.toString('latin1').split(' ');
      const [, , , qid, domain] = fields;
      requests.push(fields);
      const response = requests.length === 1 ? 'CK ' + '1'.repeat(20) + ' ' + qid :
        domain === 'sample.com.br' ? `% Copyright registro.br\r\nST 2 ${qid}\r\n${domain}\r\n2000-01-01|published\r\norg|net` :
        domain === 'other.com.br' ? `% Copyright registro.br\r\nST 0 ${qid}\r\nsample.com.br` :
        domain === 'wrong.com.br' ? `% Copyright registro.br\r\nST 0 0\r\n${domain}` :
        `% Copyright registro.br\r\nST 0 ${qid}\r\n${domain}`;
      queueMicrotask(() => this.emit('message', Buffer.from(response, 'latin1')));
    }
    close() { closes++; }
  }
  const stub = mock.method(dgram, 'createSocket', () => new Datagram());
  try {
    await withProvider('registro-br', offline, async call => {
      const { results } = await call('discover_domain_options', {
        query: 'sample', tlds: ['com.br', 'org.br'], maxBaseNames: 3, maxResults: 6, includeUnavailable: true,
      });
      const suggested = results.find((row: any) => row.domain === 'sample.org.br');
      assert.ok(suggested.suggestedBy.includes('registro-br'));
      assert.equal(suggested.availabilitySignals[0].source, 'registro-br');
      assert.equal(suggested.availability, true);
      assert.ok(!results.some((row: any) => row.domain.endsWith('net.br')));
      for (const domain of ['other.com.br', 'wrong.com.br']) {
        const { comparison } = await call('compare_domain_prices', { domain });
        assert.equal(comparison.availabilitySignals[0].status, 'failed');
      }
    });
    assert.equal(requests[0][0], '2');
    assert.equal(requests[0][1], '0'.repeat(20));
    assert.equal(requests[1][1], '1'.repeat(20));
    assert.equal(requests[1][5], '1');
    assert.ok(requests.some(fields => fields[4] === 'sample.org.br' && fields[5] === '0'));
    assert.ok(connections.every(endpoint => endpoint === 'avail.registro.br:43'));
    assert.equal(closes, connections.length);
  } finally {
    stub.mock.restore();
  }
});
