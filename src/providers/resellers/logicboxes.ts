import { TtlCache } from '../../cache.js';
import { config } from '../../config.js';
import { splitDomain } from '../../domain-utils.js';
import { json, reportPartial } from '../../http.js';
import { defineProvider, money, result, type CheckResult } from '../base.js';
import { currency, termPrice } from './common.js';

// Explicit subset of the product key table (KB 1918). Keys are unrelated
// to the public suffix for some products. Never manufacture unknown keys.
const products = new Map<string, string>([
  ['com', 'domcno'], ['net', 'dotnet'], ['org', 'domorg'], ['biz', 'dombiz'],
  ['us', 'domus'], ['info', 'dominfo'], ['ca', 'dotca'], ['co', 'dotco'],
  ['in', 'dotin'], ['de', 'dotde'], ['nl', 'dotnl'], ['me', 'dotme'],
  ['co.uk', 'thirdleveldotuk'], ['org.uk', 'thirdleveldotuk'], ['uk', 'dotuk'],
  ['co.in', 'thirdleveldotin'], ['co.nz', 'thirdleveldotnz'], ['eu', 'doteu'],
  ['es', 'dotes'], ['tv', 'dottv'], ['cn', 'dotcn'], ['club', 'dotclub'],
]);

interface Offer {
  create?: unknown;
  renew?: unknown;
  transfer?: unknown;
  early_access_fee?: unknown;
  sellingCurrencySymbol?: unknown;
}

interface Availability {
  status?: string;
  ror?: unknown;
  costHash?: Offer;
  'tm-claims-key'?: string;
}

function parse(domain: string, row: Availability): CheckResult {
  if (row?.status === 'available') {
    if (row.ror) return result(domain, 'restricted', 'registry', 'Right of registration applies');
    const offer = row.costHash;
    const premium = money(offer?.create) !== undefined;
    const fee = money(offer?.early_access_fee);
    const quote = offer && (premium || fee !== undefined) ? {
      currency: currency(offer.sellingCurrencySymbol), premium,
      reportedAmount: money(offer.create), renewalCost: money(offer.renew),
      transferCost: money(offer.transfer), mandatoryFees: fee, feesIncluded: false,
      note: 'Registration term not returned. Early access fees are additional.',
    } : undefined;
    return result(domain, premium ? 'premium' : 'available', 'registry',
      row['tm-claims-key'] ? 'Trademark claim applies' : 'LogicBoxes registry check', quote);
  }
  if (row?.status === 'regthroughus' || row?.status === 'regthroughothers') {
    return result(domain, 'registered', 'registry', 'Registered through this or another registrar');
  }
  return result(domain, row?.status === 'unknown' ? 'unknown' : 'failed', 'registry', 'No registry answer');
}

interface Product {
  addnewdomain?: Record<string, unknown>;
  renewdomain?: Record<string, unknown>;
  addtransferdomain?: Record<string, unknown>;
}

export function logicBoxes(id: string, name: string, prefix: string,
  lookupHost: 'domaincheck.httpapi.com' | 'httpapi.com' = 'domaincheck.httpapi.com') {
  const credentials = [prefix + '_USER_ID', prefix + '_API_KEY'];
  const language = prefix + '_IDN_LANGUAGE';
  const prices = new TtlCache<Record<string, Product>>(3_600_000, 1);
  async function get(path: string, params = new URLSearchParams(), lookup = false) {
    params.set('auth-userid', process.env[credentials[0]]!);
    params.set('api-key', process.env[credentials[1]]!);
    const host = lookup ? lookupHost : 'httpapi.com';
    const data = await json('https://' + host + '/api/' + path + '.json?' + params);
    if (!data || typeof data !== 'object' || Array.isArray(data) || data.status === 'ERROR') {
      throw new Error('Invalid LogicBoxes response');
    }
    return data;
  }

  return defineProvider({
    id, name, upstream: 'logicboxes', credentials, optional: [language], quotes: true, batchSize: 5,
    notes: ['Uses LogicBoxes HTTP API. Do not log query strings. Per-account IP allowlist required.',
      'IDNs require the matching registry language code in ' + language + '.'],
    async check(domains) {
      // available.json evaluates a Cartesian product. Sending all labels and
      // suffixes together would disclose names the caller never requested.
      const groups = new Map<string, string[]>();
      const records: CheckResult[] = [];
      for (const domain of domains) {
        const { sld, tld } = splitDomain(domain);
        if (sld.startsWith('xn--') && !process.env[language]) {
          records.push(result(domain, 'unsupported', 'registrar', 'Missing IDN language code'));
          continue;
        }
        const key = tld === 'uk' ? domain : (sld.startsWith('xn--') ? 'idn:' : '') + tld;
        const group = groups.get(key) ?? [];
        group.push(domain);
        groups.set(key, group);
      }
      for (const group of groups.values()) {
        const { sld, tld } = splitDomain(group[0]);
        const idn = sld.startsWith('xn--');
        const args = new URLSearchParams(idn ? { tld, idnLanguageCode: process.env[language]! } : { tlds: tld });
        for (const domain of group) args.append('domain-name', splitDomain(domain).sld);
        try {
          const data = await get(idn ? 'domains/idn-available' : 'domains/available', args, true);
          for (const [domain, row] of Object.entries(data)) records.push(parse(domain, row as Availability));
        } catch (error) {
          if (groups.size === 1) throw error;
          reportPartial('LogicBoxes suffix group failed');
          for (const domain of group) records.push(result(domain, 'failed', 'registrar', 'Suffix group failed'));
        }
      }
      return records;
    },
    async estimate(tld) {
      const product = products.get(tld);
      if (!product) return null;
      const table = await prices.getOrLoad(id, () => get('products/reseller-cost-price'));
      const entry = table[product];
      const term = Object.keys(entry?.addnewdomain ?? {}).map(Number)
        .filter(i => Number.isSafeInteger(i) && i > 0).sort((a, b) => a - b)[0];
      const price = termPrice(entry?.addnewdomain?.[term], undefined, term);
      return price ? { ...price, renewalCost: money(entry.renewdomain?.[1]),
        transferCost: money(entry.addtransferdomain?.[1]), note: 'Reseller account currency not returned' } : null;
    },
    async suggest(query, tlds, limit) {
      const args = new URLSearchParams({ keyword: query.trim().replace(/\s+/g, ' '), adult: 'false' });
      const data = await get('domains/v5/suggest-names', args);
      return Object.keys(data).filter(domain => {
        try { return tlds.includes(splitDomain(domain).tld); } catch { return false; }
      }).slice(0, limit);
    },
    async resale(query, tlds, limit) {
      const args = new URLSearchParams({ 'key-word': query.replace(/\s+/g, ''), 'no-of-results': String(limit) });
      // The premium search requires at least one extension.
      for (const tld of (tlds.length ? tlds : config.defaultTlds).slice(0, 20)) args.append('tlds', tld);
      const data = await get('domains/premium/available', args, true);
      return Object.entries(data).map(([domain, amount]) => ({
        domain, price: money(amount), currency: 'UNKNOWN', kind: 'aftermarket',
      }));
    },
  });
}

// Each branded reseller uses a distinct account and pricing table.
export const logicBoxesProviders = [
  logicBoxes('logicboxes', 'LogicBoxes', 'LOGICBOXES'),
  logicBoxes('resellerclub', 'ResellerClub', 'RESELLERCLUB'),
  logicBoxes('resellerclub-india', 'ResellerClub India', 'RESELLERCLUB_INDIA'),
  logicBoxes('netearthone', 'NetEarthOne', 'NETEARTHONE'),
  logicBoxes('whois-com', 'Whois.com', 'WHOIS_COM'),
];
