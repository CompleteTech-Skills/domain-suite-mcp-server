import { createHmac } from 'node:crypto';
import { domainToUnicode } from 'node:url';
import { z } from 'zod';
import { TtlCache } from '../../cache.js';
import { json, text } from '../../http.js';
import { splitDomain } from '../../domain-utils.js';
import { defineProvider, money, result } from '../base.js';
import { byLabel } from './registrars.js';

// Truehost returns a serialized PHP array of result objects, sometimes wrapped
// in a JSON string. Read data into Maps. Never instantiate classes or follow references.
function lookupRows(raw: string) {
  const source = raw.trim();
  const bytes = Buffer.from(source.startsWith('"') ? JSON.parse(source) : source);
  let offset = 0;
  let fields = 0;
  function fail(): never { throw new Error('Malformed Truehost lookup'); }
  function expect(token: string) {
    if (bytes.toString('ascii', offset, offset + token.length) !== token) fail();
    offset += token.length;
  }
  function number(end: string) {
    const limit = bytes.indexOf(end, offset);
    if (limit < offset || limit - offset > 30) fail();
    const token = bytes.toString('utf8', offset, limit);
    if (!/^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(token)) fail();
    offset = limit + 1;
    return Number(token);
  }
  function count() {
    const value = number(':');
    return Number.isSafeInteger(value) && value >= 0 && value <= bytes.length ? value : fail();
  }
  function string(end: string) {
    const length = count();
    expect('"');
    const value = bytes.toString('utf8', offset, offset + length);
    offset += length;
    expect('"' + end);
    return value;
  }
  function parse(depth: number): unknown {
    if (++fields > 16_000 || depth > 16) fail();
    const type = bytes.toString('ascii', offset, offset + 1);
    offset++;
    if (type === 'N') { expect(';'); return null; }
    expect(':');
    if (type === 's') return string(';');
    if (type === 'b') {
      const value = number(';');
      return value === 1 ? true : value === 0 ? false : fail();
    }
    if (type === 'i' || type === 'd') return number(';');
    if (type === 'O') string(':');
    else if (type !== 'a') fail();
    const size = count();
    expect('{');
    const data = new Map<string, unknown>();
    for (let i = 0; i < size; i++) {
      const key = parse(depth + 1);
      if (typeof key !== 'string' && typeof key !== 'number') fail();
      const name = String(key).replace(/^\0[^\0]+\0/, '');
      if (data.has(name)) fail();
      data.set(name, parse(depth + 1));
    }
    expect('}');
    return data;
  }
  if (!bytes.toString('utf8', 0, 2).startsWith('a:')) fail();
  const list = parse(0);
  if (!(list instanceof Map) || offset !== bytes.length) fail();
  return Array.from(list.values(), row => row instanceof Map ? row : fail());
}

const catalogRow = z.object({
  tld: z.string(), years: z.array(z.number().int().positive()), currencyCode: z.string(),
  registrationPrice: z.unknown(), transferPrice: z.unknown(), renewalPrice: z.unknown(),
});

export function truehost(site: 'truehost.cloud' | 'truehost.co.ke') {
  const kenya = site === 'truehost.co.ke';
  const prefix = kenya ? 'TRUEHOST_KE' : 'TRUEHOST';
  const base = `https://${site}/cloud/modules/addons/DomainsReseller/api/index.php`;
  const catalog = new TtlCache<z.infer<typeof catalogRow>[]>(86_400_000, 1);
  function headers() {
    const username = process.env[prefix + '_USERNAME']!;
    const hour = new Date().toISOString().slice(2, 13).replace('T', ' ');
    const hex = createHmac('sha256', `${username}:${hour}`).update(process.env[prefix + '_API_KEY']!).digest('hex');
    return { username, token: Buffer.from(hex).toString('base64') };
  }
  return defineProvider({
    id: kenya ? 'truehost-ke' : 'truehost', name: `Truehost (${site})`, upstream: 'Truehost',
    credentials: [prefix + '_USERNAME', prefix + '_API_KEY'], optional: [prefix + '_CURRENCY'],
    batchSize: 5, minIntervalMs: 500, notes: ['Set the account currency for price estimates.'],
    async check(domains) {
      return byLabel(domains, async (label, tlds) => {
        const searchTerm = domainToUnicode(label);
        const body = new URLSearchParams({
          searchTerm, punyCodeSearchTerm: label, isIdnDomain: searchTerm === label ? '0' : '1',
          isWhmcs: '1', premiumEnabled: '0',
        });
        tlds.forEach((tld, index) => body.set(`tldsToInclude[${index}]`, `.${tld}`));
        const raw = await text(base + '/domains/lookup', { method: 'POST', headers: headers(), body });
        return lookupRows(raw).map(row => {
          const name = row.get('domainName') ?? (String(row.get('sld')) + '.' + String(row.get('tld')).replace(/^\./, ''));
          if (row.get('legacyStatus') === 'error' || row.get('status') === 'unknown') {
            return result(name, 'unknown', 'registrar', 'No registry answer');
          }
          if (row.get('isRegistered') === true) return result(name, 'registered', 'registry', 'Registered');
          if (row.get('isAvailable') === true) return result(name, 'available', 'registry', 'Truehost registration check');
          if (row.get('isAvailable') === false) return result(name, 'unavailable', 'registry', 'Unavailable');
          return result(name, 'failed', 'registrar', 'Missing availability');
        });
      });
    },
    async estimate(tld) {
      const currency = process.env[prefix + '_CURRENCY']?.trim().toUpperCase();
      if (!currency) return null;
      const prices = await catalog.getOrLoad(process.env[prefix + '_USERNAME']!, async () =>
        z.array(catalogRow).parse(await json(base + '/tlds/pricing', { headers: headers() })));
      const row = prices.find(entry => entry.tld === `.${tld}` && entry.currencyCode === currency);
      if (!row || !row.years.length || money(row.registrationPrice) === undefined) return null;
      return {
        currency, minimumRegistrationYears: Math.min(...row.years), registrationCost: money(row.registrationPrice),
        renewalCost: money(row.renewalPrice), transferCost: money(row.transferPrice),
      };
    },
  });
}

// Register.ly asks non-PHP clients not to port its unverified authentication formula.
// The operator supplies the short-lived token and the exact suffix spelling authorized for their account.
export const registerLy = defineProvider({
  id: 'register-ly', name: 'Register.ly', upstream: 'register.ly',
  credentials: ['REGISTERLY_USERNAME', 'REGISTERLY_TOKEN', 'REGISTERLY_TLDS'], batchSize: 1,
  notes: ['Supply the current token and comma-delimited accepted TLD spellings from the vendor.'],
  async check([domain]) {
    const { sld, tld } = splitDomain(domain);
    const approved = process.env.REGISTERLY_TLDS!.split(',').map(x => x.trim()).find(x => x === tld || x === `.${tld}`);
    if (!approved) return [result(domain, 'unsupported', 'registrar', 'Suffix not configured')];
    const body = new URLSearchParams({ searchTerm: sld, 'tldsToInclude[]': approved, premiumEnabled: '0' });
    const rows = await json('https://my.register.ly/modules/addons/DomainsReseller/api/index.php/domains/lookup', {
      method: 'POST', body, headers: { username: process.env.REGISTERLY_USERNAME!, token: process.env.REGISTERLY_TOKEN! },
    });
    return z.array(z.object({
      domainName: z.string(), isAvailable: z.boolean(), isRegistered: z.boolean(), status: z.string(),
    })).parse(rows).map(row => {
      if (row.isRegistered && row.isAvailable) return result(row.domainName, 'unknown', 'registry', 'Conflicting flags');
      if (row.isAvailable) return result(row.domainName, 'available', 'registry', 'Register.ly check');
      if (row.status === 'reserved') return result(row.domainName, 'reserved', 'registry', 'Registry reservation');
      return result(row.domainName, row.isRegistered ? 'registered' : 'unavailable', 'registry', 'Register.ly unavailable');
    });
  },
});
