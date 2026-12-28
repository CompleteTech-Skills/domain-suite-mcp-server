// Registro.br IsAvail v2. See Protocolo-ISAVAIL.txt and python/avail_client.py in
// https://ftp.registro.br/pub/isavail/isavail-0.10.tar.gz (production host in the latter).
import dgram from 'node:dgram';
import { randomInt } from 'node:crypto';
import { domainToUnicode } from 'node:url';
import { normalizeDomain, splitDomain } from '../../domain-utils.js';
import { spendRequest } from '../../http.js';
import { defineProvider, result } from '../base.js';

let cookie = '0'.repeat(20);
let pausedUntil = 0;

// A connected datagram socket only receives traffic from the specified peer.
// The service may challenge the first packet with an IP-bound cookie.
async function exchange(domain: string, suggest: boolean) {
  const fqdn = domainToUnicode(domain);
  if (!fqdn || /[^\x21-\xff]/u.test(fqdn)) throw new Error('Unsupported IsAvail encoding.');
  if (Date.now() < pausedUntil) throw new Error('IsAvail paused.');
  const id = String(randomInt(1, 10_000_000_000));
  const socket = dgram.createSocket('udp4');
  let timer: NodeJS.Timeout | undefined;
  try {
    const answer = await new Promise<string>((resolve, reject) => {
      let challenged = false;
      const fail = () => reject(new Error('IsAvail lookup failed.'));
      const send = () => {
        try {
          spendRequest();
          socket.send(Buffer.from(`2 ${cookie} 0 ${id} ${fqdn} ${Number(suggest)}`, 'latin1'));
        } catch (error) {
          reject(error);
        }
      };
      timer = setTimeout(fail, 4000);
      socket.once('error', fail);
      socket.on('message', (packet) => {
        if (packet.length > 4096) return fail();
        const message = packet.toString('latin1').trim();
        const challenge = /^CK ([a-f0-9]{20}) (\d{1,10})$/.exec(message);
        if (!challenge) return resolve(message);
        if (challenged || challenge[2] !== id) return fail();
        challenged = true;
        cookie = challenge[1];
        send();
      });
      socket.connect(43, 'avail.registro.br', send);
    });

    const [copyright, statusLine, name, detail, alternatives] = answer.split(/\r?\n/);
    if (statusLine === 'ST 8') {
      pausedUntil = Date.now() + 60_000;
      throw new Error('IsAvail service error.');
    }
    const status = /^ST ([0-9]) (\d{1,10})$/.exec(statusLine);
    if (!copyright.startsWith('%') || !status || status[2] !== id ||
        !name || normalizeDomain(name.split('|')[0]) !== domain) {
      throw new Error('Invalid IsAvail response.');
    }
    return { code: status[1], detail, alternatives };
  } finally {
    clearTimeout(timer);
    socket.close();
  }
}

export const registroBr = defineProvider({
  id: 'registro-br', name: 'Registro.br IsAvail', upstream: 'registro-br',
  credentials: [], batchSize: 1, maxRequests: 8,
  notes: ['.br only. Plaintext UDP port 43. Release queues and competing tickets need manual review.'],
  async check([domain]) {
    if (!domain.endsWith('.br')) return [result(domain, 'unsupported', 'registry', 'Requires .br.')];
    const { code, detail } = await exchange(domain, false);
    switch (code) {
      case '0': return [result(domain, 'available', 'registry', 'IsAvail reports available.')];
      case '1': return [result(domain, 'restricted', 'registry', 'Competing registration tickets.')];
      case '2': return [result(domain, 'registered', 'registry', 'IsAvail reports registered.')];
      case '3': return [result(domain, /^reserved\b/i.test(detail) ? 'reserved' : 'unavailable',
        'registry', 'IsAvail reports unavailable.')];
      case '4': return [result(domain, 'unsupported', 'registry', 'Registry rejected this name.')];
      case '5': case '6': case '7': case '9':
        return [result(domain, 'restricted', 'registry', 'Subject to the registry release process.')];
      default: return [result(domain, 'failed', 'registry', 'Unexpected IsAvail status.')];
    }
  },
  async suggest(query, tlds, limit) {
    const suffix = tlds.find(tld => tld.endsWith('.br'));
    if (!suffix || !/^[\p{L}\p{N} -]+$/u.test(query)) return [];
    const domain = normalizeDomain(`${query.replace(/ +/g, '')}.${suffix}`);
    const { sld } = splitDomain(domain);
    const { code, alternatives } = await exchange(domain, true);
    if (!['2', '3'].includes(code) || !alternatives) return [];
    return alternatives.split('|')
      .map(item => `${item.toLowerCase()}.br`)
      .filter(item => tlds.includes(item))
      .slice(0, limit)
      .map(item => `${sld}.${item}`);
  },
});
