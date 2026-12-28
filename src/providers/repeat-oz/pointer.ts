import { createHash } from 'node:crypto';
import { XMLBuilder, XMLParser, XMLValidator } from 'fast-xml-parser';
import { splitDomain } from '../../domain-utils.js';
import { readText, request, reserveSession } from '../../http.js';
import { defineProvider, result, type CheckResult } from '../base.js';

const builder = new XMLBuilder();
const parser = new XMLParser({ parseTagValue: false, processEntities: false });
const checksum = (s: string) => createHash('md5').update(s).digest('hex');

export const pointer = defineProvider({
  id: 'pointer-gr', name: 'Pointer.gr', upstream: 'pointer-gr',
  credentials: ['POINTER_GR_USERNAME', 'POINTER_GR_PASSWORD'],
  batchSize: 10, concurrency: 1, requestsPerBatch: 2, requestsPerDomain: 1,
  notes: ['Use dedicated reseller API credentials only. Sends a separate check per suffix.'],
  async check(domains) {
    const username = process.env.POINTER_GR_USERNAME!;
    const password = process.env.POINTER_GR_PASSWORD!;
    // Follow pointer_api.php (not the generic API.md login illustration).
    // domainCheck signs the session key without echoing it in the payload.
    async function send(action: 'login' | 'domainCheck' | 'logout', payload: object, key = '') {
      const body = builder.build({ pointer: {
        ...payload, username, chksum: checksum(username + password + action + key),
      } });
      const xml = await readText(await request('https://www.pointer.gr/api', {
        method: 'POST', headers: { 'Content-Type': 'text/xml', testserver: '0' }, body,
      }, [], { retry: false, cleanup: action === 'logout' }));
      if (/<!DOCTYPE/i.test(xml) || XMLValidator.validate(xml) !== true) throw new Error('Invalid Pointer XML');
      const row = parser.parse(xml)?.pointer;
      if (row?.code !== '200') throw new Error('Pointer session operation failed');
      return row;
    }
    // Pointer checks every label against every suffix. Avoid extra disclosures.
    const groups = new Map<string, string[]>();
    for (const name of domains) {
      const { sld, tld } = splitDomain(name);
      groups.set(tld, [...groups.get(tld) ?? [], sld]);
    }
    return reserveSession(groups.size + 2, async () => {
      const key = (await send('login', { login: { password: checksum(password) } })).login?.key;
      if (typeof key !== 'string' || !key) throw new Error('Missing Pointer session key');
      try {
        const rows: CheckResult[] = [];
        for (const [tld, labels] of groups) {
          const data = await send('domainCheck', { 'domain-check': {
            domains: { domain: labels }, tlds: { tld: '.' + tld },
          } }, key);
          const items = data['domain-check']?.result?.item;
          for (const item of Array.isArray(items) ? items : [items]) {
            if (typeof item?.domain !== 'string' || !labels.some(sld =>
              item.domain.toLowerCase().replace(/\.$/, '') === sld + '.' + tld)) continue;
            rows.push(result(item.domain, item.available === '1' ? 'available' :
              item.available === '0' ? 'unavailable' : 'failed', 'registry', 'Pointer production domain check'));
          }
        }
        return rows;
      } finally {
        await send('logout', { logout: '', key }, key);
      }
    });
  },
});
