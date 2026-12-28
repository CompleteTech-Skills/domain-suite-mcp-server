import { normalizeDomain } from '../../domain-utils.js';
import { json, reportPartial, text } from '../../http.js';
import { defineProvider, money, result, type CheckResult } from '../base.js';
import { basic, termPrice } from './common.js';

async function get(path: string, params: URLSearchParams) {
  const data = await json('https://rest.rrpproxy.net/v1/' + path + '?' + params, {
    headers: basic(process.env.CNR_LOGIN!, process.env.CNR_PASSWORD!),
  });
  if (data?.code !== 200 || !data.property) throw new Error('Invalid RRPproxy response');
  return data.property;
}

async function addPrice(check: CheckResult) {
  // DomainPrice is per-name. Do not expand a native batch into N additional requests.
  try {
    const price = await get('domain/' + check.domain + '/price', new URLSearchParams({ type: 'ADD' }));
    if (normalizeDomain(price.domain) !== check.domain || !/^add(domain)?$/i.test(price.type)) {
      throw new Error('Mismatched DomainPrice response');
    }
    const term = /^y(ear)?s?$/i.test(price.periodtype) ? price.period : undefined;
    const premium = /^(1|true|yes)$/i.test(price.premium);
    const quote = termPrice(price.price, price.currency, term, premium);
    if (quote) {
      if (premium) check.status = 'premium';
      quote.promotion = price.promotion?.length ? 'Promotion applied' : undefined;
      quote.mandatoryFees = money(price.vat);
      quote.note = 'Charged amount. VAT inclusion unspecified.';
      check.quote = quote;
    }
  } catch {
    reportPartial('DomainPrice unavailable');
  }
}

export const centralnic = defineProvider({
  id: 'centralnic', name: 'CentralNic Reseller', upstream: 'centralnic',
  credentials: ['CNR_LOGIN', 'CNR_PASSWORD'], quotes: true, batchSize: 32,
  notes: ['DomainPrice requested for single available names. Aftermarket uses Sedo via XRRP. Do not log URLs.'],
  async check(domains) {
    const params = new URLSearchParams();
    for (const domain of domains) params.append('domain', domain);
    const data = await get('domain/-/availability', params);
    if (!Array.isArray(data.domain) || !Array.isArray(data.domaincheck) ||
        data.domain.length !== data.domaincheck.length) return [];
    const records: CheckResult[] = data.domain.map((name: string, index: number) => {
      const entry = data.domaincheck[index];
      const code = typeof entry === 'string' ? entry.split(/\s/)[0] : undefined;
      const status = code === '210' ? 'available' : code === '211' ? 'unavailable' : 'failed';
      return result(name, status, 'registry', 'CentralNic CheckDomains');
    });
    if (domains.length === 1 && records.length === 1 && records[0].status === 'available' &&
        normalizeDomain(records[0].domain) === domains[0]) {
      records[0].domain = domains[0];
      await addPrice(records[0]);
    }
    return records;
  },
  async suggest(query, tlds, limit) {
    const params = new URLSearchParams({ name: query, 'max-results': String(Math.min(99, limit)) });
    for (const tld of tlds) params.append('tld', tld);
    const { name } = await get('domain/SUGGEST/suggestion', params);
    if (!Array.isArray(name)) throw new Error('Invalid suggestion response');
    return name.filter(item => typeof item === 'string');
  },
  async resale(query, _tlds, limit) {
    // REST's documented property schema only contains pagination fields.
    // The HTTPS command gateway documents the indexed listing fields.
    const args = new URLSearchParams({
      s_login: process.env.CNR_LOGIN!, s_pw: process.env.CNR_PASSWORD!,
      command: 'QueryAftermarketList', keyword: query, provider: 'sedo', limit: String(limit),
    });
    const response = await text('https://api.rrpproxy.net/api/call?' + args);
    if (!/^code\s*=\s*200\s*$/im.test(response)) throw new Error('Aftermarket request failed');
    const rows = new Map<string, Map<string, string>>();
    for (const match of response.matchAll(/^property\[(domain|minimum price|listing type)\]\[(\d+)\]\s*=\s*([^\n\r]*)$/gim)) {
      const fields = rows.get(match[2]) ?? new Map();
      fields.set(match[1].toLowerCase(), match[3].trim());
      rows.set(match[2], fields);
    }
    return [...rows.values()].filter(row => row.has('domain')).map(row => ({
      domain: row.get('domain')!, price: money(row.get('minimum price')), currency: 'UNKNOWN',
      kind: row.get('listing type') === 'make_offer' ? 'make offer' : 'aftermarket', upstream: 'sedo',
    }));
  },
});
