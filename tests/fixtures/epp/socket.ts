import { Duplex } from 'node:stream';
import { mock } from 'node:test';
import tls from 'node:tls';

// Synthetic RFC 5730/31/34 wire fixture. No network, keys, or provider traffic.
// Custom namespaces and extension replies follow the primary sources in docs/providers/epp.json.
const epp = 'urn:ietf:params:xml:ns:epp-1.0';
const standard = 'urn:ietf:params:xml:ns:domain-1.0';
interface MockOptions {
  reason?: 'Reserved' | 'Reserved A';
  epp?: string;
  domainUri?: string;
  extensions?: string[];
  extensionData?: string;
  bad?: 'wrongId' | 'login' | 'malformed' | 'oversized' | 'certificate' | 'doctype' | 'truncated';
}

export function mockEpp(available: string, unavailable?: string, opts: MockOptions = {}) {
  const frames: string[] = [];
  const connections: tls.ConnectionOptions[] = [];
  const sockets: Duplex[] = [];
  const domain = opts.domainUri ?? standard;
  const stub = mock.method(tls, 'connect', (config: tls.ConnectionOptions) => {
    connections.push(config);
    function emit(body: string) {
      const frame = Buffer.from('0000<epp xmlns="' + (opts.epp ?? epp) + '">' + body + '</epp>');
      frame.writeUInt32BE(frame.length);
      sock.push(frame.subarray(0, 2));
      setImmediate(() => sock.push(frame.subarray(2)));
    }
    const sock = new Duplex({
      read() {},
      write(frame: Buffer, _encoding, done) {
        if (frame.length !== frame.readUInt32BE()) return done(new Error('Wrong EPP frame length'));
        const xml = frame.subarray(4).toString();
        frames.push(xml);
        const transaction = xml.match(/<clTRID>([^<]+)<\/clTRID>/)?.[1];
        const check = xml.includes('<check>');
        const id = check && opts.bad === 'wrongId' ? 'wrong' : transaction;
        const code = opts.bad === 'login' ? 2200 : xml.includes('<logout/>') ? 1500 : 1000;
        const missing = unavailable ? `<d:cd><d:name avail="0">${unavailable}</d:name><d:reason>${opts.reason ?? 'Reserved'}</d:reason></d:cd>` : '';
        const data = check ? `<resData><d:chkData xmlns:d="${domain}">${missing}` +
          `<d:cd><d:name avail="true">${available.toUpperCase()}</d:name></d:cd></d:chkData></resData>` +
          (opts.extensionData ? `<extension>${opts.extensionData}</extension>` : '') : '';
        emit(`<response><result code="${code}"><msg>untrusted diagnostic</msg></result>${data}` +
          `<trID><clTRID>${id}</clTRID><svTRID>sample</svTRID></trID></response>`);
        done();
      },
    });
    sockets.push(sock);
    Object.assign(sock, { authorized: opts.bad !== 'certificate' });
    const objects = [domain, 'urn:ietf:params:xml:ns:contact-1.0', 'urn:ietf:params:xml:ns:host-1.0',
      'urn:ietf:params:xml:ns:tracking-1.0'].map(s => '<objURI>' + s + '</objURI>').join('');
    const ext = opts.extensions?.map(s => '<extURI>' + s + '</extURI>').join('') ?? '';
    if (opts.bad === 'oversized') sock.push(Buffer.from([0xff, 0xff, 0xff, 0xff]));
    else if (opts.bad === 'truncated') { sock.push(Buffer.alloc(2)); sock.push(null); }
    else if (opts.bad === 'malformed') emit('<broken>');
    else if (opts.bad === 'doctype') emit('<!DOCTYPE sample>');
    else emit('<greeting><svID>fixture</svID><svcMenu><version>1.0</version><lang>en</lang><lang>vi</lang>' +
        objects + (ext ? '<svcExtension>' + ext + '</svcExtension>' : '') + '</svcMenu></greeting>');
    return sock;
  });
  return { frames, connections, sockets, restore: () => stub.mock.restore() };
}

/** Point certificate inputs at non-secret placeholder bytes. TLS itself is mocked. */
export function eppEnv(provider: string, zone: string): Record<string, string> {
  const prefix = provider.replaceAll('-', '_').toUpperCase() + '_';
  return {
    [prefix + 'ZONE']: zone, [prefix + 'HOST']: 'epp.fixture.invalid',
    [prefix + 'CERT_FILE']: 'package.json', [prefix + 'KEY_FILE']: 'tsconfig.json',
    [prefix + 'PASSWORD']: 'synthetic<&>',
  };
}
