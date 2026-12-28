import assert from 'node:assert/strict';
import { Duplex } from 'node:stream';
import test from 'node:test';
import tls from 'node:tls';
import { providers } from '../src/providers/epp.js';
import { eppEnv, mockEpp } from './fixtures/epp/socket.js';
import { withProvider } from './helpers.js';

const registry = 'epp.fixture.invalid';
const fee = 'urn:ietf:params:xml:ns:epp:fee-1.0';
const charge = 'http://www.unitedtld.com/epp/charge-1.0';
const store = 'http://www.verisign-grs.com/epp/namestoreExt-1.1';
const profiles = [
  ['dns-belgium', 'be', 'epp.registry.be', 33128],
  ['nominet', 'co.uk', 'epp.nominet.org.uk'],
  ['nominet-dragon', 'wales', 'wales.epp.nominet.uk'],
  ['internetnz', 'co.nz', 'epp.irs.net.nz'],
  ['norid', 'no', 'epp.norid.no'],
  ['punktum', 'dk', 'epp.dk-hostmaster.dk'],
  ['internetstiftelsen', 'se', 'epp.iis.se'],
  ['afnic', 'fr', 'epp.nic.fr'],
  ['cznic', 'cz', 'epp.nic.cz'],
  ['eis', 'ee', 'reg.internet.ee'],
  ['verisign', 'com', registry],
  ['centralnic', 'art', registry],
  ['identity-digital', 'social', registry],
  ['zarc', 'co.za', registry],
  ['hkirc', 'com.hk', registry],
  ['sgnic', 'sg', registry],
  ['vnnic', 'vn', registry],
  ['nic-chile', 'cl', 'registry.nic.cl'],
  ['registro-br', 'com.br', registry],
  ['google-registry', 'app', registry],
  ['tango', 'bayern', registry],
  ['core', 'swiss', registry],
  ['godaddy-registry', 'biz', registry],
  ['teleinfo', 'xn--vuq861b', registry],
  ['gmo-registry', 'shop', registry],
  ['zdns', 'wang', registry],
  ['jprs', 'jprs', registry],
  ['lemarit', 'gea', registry],
  ['ryce', 'wien', registry],
  ['saiyu', 'xn--xhq521b', registry],
  ['sidn-business', 'amsterdam', registry],
  ['tldbox', 'berlin', registry],
  ['tucows-registry', 'click', registry],
  ['whois-corp', 'samsung', registry],
  ['registry-co', 'co', 'epp.registry.co'],
] as const;

for (const [code, zone, host, port = 700] of profiles) {
  const id = 'epp-' + code;
  test(id + ' verifies exact names via the registry-specific TLS session', async () => {
    const provider = providers.find(p => p.id === id)!;
    const name = 'sample.' + zone;
    const other = 'another.' + zone;
    const omitted = 'omission.' + zone;
    const batch = provider.batchSize > 1;
    const extensionData = code === 'verisign'
      ? `<ns:namestoreExt xmlns:ns="${store}"><ns:subProduct>dotCOM</ns:subProduct></ns:namestoreExt>`
      : code === 'identity-digital'
        ? `<c:chkData xmlns:c="${charge}"><c:cd><c:name>${name}</c:name><c:set><c:category>premium</c:category><c:type>price</c:type><c:amount command="create">99</c:amount></c:set></c:cd></c:chkData>`
        : provider.quotes
          ? `<f:chkData xmlns:f="${fee}"><f:currency>EUR</f:currency><f:cd avail="1"><f:objID>${name}</f:objID>` +
            '<f:command name="create"><f:period unit="y">1</f:period><f:fee>9.90</f:fee></f:command>' +
            '<f:command name="renew"><f:period unit="y">1</f:period><f:fee>11</f:fee></f:command></f:cd></f:chkData>' : '';
    const wire = mockEpp(name, batch ? other : undefined, {
      epp: code === 'eis' ? 'https://epp.tld.ee/schema/epp-ee-1.0.xsd' : undefined,
      domainUri: code === 'eis' ? 'https://epp.tld.ee/schema/domain-eis-1.0.xsd'
        : code === 'cznic' ? 'http://www.nic.cz/xml/epp/domain-1.4' : undefined,
      extensions: [store, fee, charge, 'urn:ietf:params:xml:ns:brdomain-1.0', 'urn:dkhm:params:xml:ns:dkhm-4.5', 'urn:ietf:params:xml:ns:ext-1.0',
        'http://www.afnic.fr/xml/epp/frnic-2.0', 'urn:ietf:params:xml:ns:rgp-1.0'],
      extensionData,
    });
    try {
      await withProvider(id, () => { throw new Error('Unexpected HTTP'); }, async call => {
        const { ranking } = await call('assess_domain_candidates', {
          domains: batch ? [name, other, omitted] : [name], query: 'sample',
        });
        const signal = (domain: string) => ranking.find((r: any) => r.domain === domain).availabilitySignals[0];
        assert.equal(signal(name).source, id);
        assert.equal(signal(name).evidence, 'registry');
        assert.equal(signal(name).available, true, signal(name).note);
        if (batch) {
          assert.equal(signal(other).status, 'reserved');
          assert.equal(signal(omitted).status, 'failed');
        }
        assert.equal(wire.connections.length, 1);
        const [conn] = wire.connections;
        assert.equal(conn.host, host);
        assert.equal(conn.port, port);
        assert.equal(conn.servername, host);
        assert.equal(conn.rejectUnauthorized, true);
        assert.equal(!!conn.cert && !!conn.key, [...provider.credentials, ...provider.optional ?? []].some(s => s.endsWith('_CERT_FILE')));
        assert.equal(wire.frames.length, 3);
        assert.match(wire.frames[0], /<pw>synthetic&lt;&amp;&gt;<\/pw>/);
        assert.match(wire.frames[1], /<check><domain:check/);
        assert.ok(wire.frames[1].includes('<domain:name>' + name + '</domain:name>'));
        if (code === 'registro-br') assert.match(wire.frames[1], /<br:organization>fixture<\/br:organization>/);
        assert.match(wire.frames[2], /<logout\/>/);
        assert.ok(wire.sockets[0].destroyed);
        assert.doesNotMatch(JSON.stringify(ranking), /untrusted diagnostic|synthetic/);
        if (provider.quotes) {
          const quote = ranking.find((r: any) => r.domain === name).quotes[0];
          assert.equal(quote.registrar, id);
          assert.equal(quote.exact, true);
          if (code === 'identity-digital') {
            assert.equal(quote.currency, 'UNKNOWN');
            assert.equal(quote.totalInitialCost, 99);
            assert.equal(quote.premium, true);
            assert.equal(quote.registrationCost, undefined);
          } else {
            assert.match(wire.frames[1], /fee:check/);
            assert.equal(quote.currency, 'EUR');
            assert.equal(quote.registrationCost, 9.90);
            assert.equal(quote.renewalCost, 11);
          }
        }
        const unsupported = await call('compare_domain_prices', { domain: 'sample.dev' });
        assert.equal(unsupported.comparison.availabilitySignals[0].status, 'unsupported');
        assert.equal(wire.connections.length, 1);
      }, eppEnv(id, zone));
    } finally { wire.restore(); }
  });
}

test('NASK uses only the loopback ElasticName check and rejects mock mode', async () => {
  const sent: { url: string; body: any }[] = [];
  for (const mode of ['mock', 'prod']) {
    await withProvider('epp-nask', async req => {
      sent.push({ url: req.url, body: await req.json() });
      return Response.json({ success: true, domain: 'sample.pl', available: true, available_reserve: false });
    }, async call => {
      const { comparison } = await call('compare_domain_prices', { domain: 'sample.pl' });
      assert.equal(comparison.consensusAvailable, mode === 'prod' ? true : null);
      assert.equal(comparison.availabilitySignals[0].source, 'epp-nask');
      assert.equal(sent.length, mode === 'prod' ? 1 : 0);
    }, { EPP_NASK_ENVIRONMENT: mode });
  }
  assert.deepEqual(sent, [{ url: 'http://127.0.0.1:9000/api/domain/check',
    body: { user: 'fixture', password: 'fixture', domain: { name: 'sample.pl' } } }]);
});

for (const [id, zone, draft, key] of [
  ['epp-centralnic', 'art', '0.5', 'name'], ['epp-internetnz', 'nz', '0.9', 'objID'],
] as const) {
  test(id + ' supports the registry-specific fee extension with signed promotions', async () => {
    const uri = 'urn:ietf:params:xml:ns:fee-' + draft;
    const domain = 'sample.' + zone;
    const discount = draft === '0.5' ? '<f:fee>-2.00</f:fee>' : '<f:credit>-2.00</f:credit>';
    const wire = mockEpp(domain, undefined, {
      extensions: [uri], extensionData: `<f:chkData xmlns:f="${uri}"><f:cd><f:${key}>${domain}</f:${key}>` +
        '<f:currency>NZD</f:currency><f:command>create</f:command><f:period unit="y">1</f:period>' +
        '<f:fee>12.55</f:fee>' + discount + '<f:class>premium</f:class></f:cd></f:chkData>',
    });
    try {
      await withProvider(id, () => new Response(), async call => {
        const { comparison } = await call('compare_domain_prices', { domain });
        assert.ok(wire.frames[1].includes(`<fee:${key}>${domain}</fee:${key}>`));
        assert.equal(comparison.availabilitySignals[0].status, 'premium');
        assert.equal(comparison.quotes[0].currency, 'NZD');
        assert.equal(comparison.quotes[0].registrationCost, 10.55);
        assert.ok(comparison.quotes[0].promotion);
      }, eppEnv(id, zone));
    } finally { wire.restore(); }
  });
}

test('EPP fails closed on an invalid session, transaction or XML frame', async () => {
  const id = 'epp-dns-belgium';
  for (const bad of ['oversized', 'truncated', 'wrongId', 'malformed', 'doctype', 'login', 'certificate'] as const) {
    const wire = mockEpp('sample.be', undefined, { bad });
    try {
      await withProvider(id, () => new Response(), async call => {
        const { comparison } = await call('compare_domain_prices', { domain: 'sample.be' });
        assert.equal(comparison.consensusAvailable, null);
        assert.equal(comparison.availabilitySignals[0].status, 'failed');
        assert.doesNotMatch(JSON.stringify(comparison), /untrusted diagnostic|synthetic/);
        assert.equal(wire.frames.length, bad === 'wrongId' ? 2 : bad === 'login' ? 1 : 0);
        assert.ok(wire.sockets[0].destroyed);
      }, eppEnv(id, 'be'));
    } finally { wire.restore(); }
  }
});

test('EPP requires production configuration before touching the network', async () => {
  const id = 'epp-verisign';
  const wire = mockEpp('sample.com');
  try {
    for (const invalid of [{ EPP_VERISIGN_HOST: 'https://fixture.invalid' }, { EPP_VERISIGN_ZONE: 'org' },
      { EPP_VERISIGN_HOST: 'ote.fixture.invalid' }, { EPP_VERISIGN_PASSWORD: undefined }]) {
      await withProvider(id, () => new Response(), async call => {
        const { comparison } = await call('compare_domain_prices', { domain: 'sample.com' });
        assert.equal(comparison.consensusAvailable, null);
        assert.equal(wire.connections.length, 0);
      }, { ...eppEnv(id, 'com'), ...invalid });
    }
  } finally { wire.restore(); }
});

test('EPP socket deadline closes an idle registry connection', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const socket = new Duplex({ read() {} });
  t.mock.method(tls, 'connect', () => socket);
  const provider = providers.find(p => p.id === 'epp-dns-belgium')!;
  await withProvider(provider.id, () => new Response(), async () => {
    const check = provider.check!(['sample.be']);
    t.mock.timers.tick(6001);
    await assert.rejects(check, /protocol failure/);
    assert.equal(socket.destroyed, true);
  });
});
