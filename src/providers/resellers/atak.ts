import { json } from '../../http.js';
import { defineProvider, money, result, type CheckResult } from '../base.js';
import { basic, post, termPrice, years } from './common.js';

interface Rate {
  period: number;
  price: unknown;
  currency: string;
  type?: string;
}

function rates(register: Rate[], renew: Rate[], transfer: Rate[]) {
  const first = register.filter(r => years(r?.period)).sort((a, b) => a.period - b.period)[0];
  if (!first) return null;
  const price = termPrice(first.price, first.currency, first.period);
  if (!price) return null;
  const annual = (list: Rate[]) => money(list.find(
    r => r?.period === 1 && r.currency === price.currency && price.currency !== 'UNKNOWN'
  )?.price);
  return { ...price, renewalCost: annual(renew), transferCost: annual(transfer) };
}

interface DnaEntry extends Rate {
  domainName: string;
  status: string;
  isPremium?: boolean;
  isDocumentRequired?: boolean;
}

function dnaCheck(row: DnaEntry): CheckResult {
  const domain = row.domainName;
  switch (row.status) {
    case 'AVAILABLE': {
      const premium = typeof row.isPremium === 'boolean' ? row.isPremium : undefined;
      const quote = termPrice(row.price, row.currency, row.period, premium);
      if (row.isDocumentRequired) return result(domain, 'restricted', 'registry', 'Registry requires documents', quote);
      return result(domain, premium ? 'premium' : 'available', 'registry', 'Domain Name API registry search', quote);
    }
    case 'NOTAVAILABLE': return result(domain, 'registered', 'registry', 'Domain taken');
    case 'UNSUPPORTEDTLD': return result(domain, 'unsupported', 'registrar', 'Extension not sold');
    case 'INVALIDDOMAINNAME': return result(domain, 'restricted', 'registrar', 'Name not accepted');
    case 'NONE': return result(domain, 'unknown', 'registry', 'No registry result');
    default: return result(domain, 'failed', 'registry', 'Invalid or failed registry result');
  }
}

const dnaUrl = 'https://api.domainresellerapi.com/api/v1/';
const dnaHeaders = () => ({
  'X-API-KEY': process.env.DOMAINNAMEAPI_KEY!,
  __reseller: process.env.DOMAINNAMEAPI_RESELLER_ID!,
});

export const domainNameApi = defineProvider({
  id: 'domainnameapi', name: 'Domain Name API', upstream: 'domainnameapi',
  credentials: ['DOMAINNAMEAPI_KEY', 'DOMAINNAMEAPI_RESELLER_ID'], batchSize: 30,
  quotes: true, cacheMs: 10_000, estimateCacheMs: 86_400_000, minIntervalMs: 510,
  notes: ['IP allowlist. One search costs 1 rate-limit point, a batch costs 10.'],
  async check(domains) {
    const names = domains.map(domainName => ({ domainName }));
    if (names.length === 1) {
      const data = await json(dnaUrl + 'domains/search', post(names[0], dnaHeaders()));
      if (data?.success !== true || typeof data.info?.domainName !== 'string') return [];
      return [dnaCheck(data.info)];
    }
    // The envelope reflects only the LAST item. Read each row independently.
    const data = await json(dnaUrl + 'domains/bulk-search', post(names, dnaHeaders()));
    if (!Array.isArray(data?.infos)) return [];
    return data.infos.filter((row: DnaEntry) => typeof row?.domainName === 'string').map(dnaCheck);
  },
  async estimate(tld) {
    const params = new URLSearchParams({ filterText: tld, maxResultCount: '500' });
    const data = await json(dnaUrl + 'products/tlds?' + params, { headers: dnaHeaders() });
    const entry = data?.items?.find((item: {name: string}) => item?.name === tld);
    const price = entry?.prices?.find((row: {priceGroup: string}) => row?.priceGroup === 'Standard');
    return price ? rates(price.register, price.renew ?? [], price.transfer ?? []) : null;
  },
});

const atakUrl = 'https://api.atakdomain.com/api/v1/';
const atakAuth = () => ({ headers: basic(process.env.ATAK_CUSTOMER_NUMBER!, process.env.ATAK_API_KEY!) });

export const atakDomain = defineProvider({
  id: 'atakdomain', name: 'Atak Domain', upstream: 'atakdomain', quotes: true,
  credentials: ['ATAK_CUSTOMER_NUMBER', 'ATAK_API_KEY'], batchSize: 1, bulk: false,
  explicitOnly: true, independentCatalog: true, cacheMs: 10_000,
  notes: ['Individual searches only. API usage agreement §5 prohibits bulk domain queries.'],
  async check([name]) {
    const row = await json(atakUrl + 'domains/availability?domainName=' + encodeURIComponent(name), atakAuth());
    if (typeof row?.domainName !== 'string') return [];
    const domain = row.domainName;
    switch (row.availability) {
      case 'Available': {
        const premium = typeof row.isPremiumName === 'boolean' ? row.isPremiumName : undefined;
        const subtotal = money(row.totalPrice);
        const vat = money(row.vat);
        const quote = termPrice(subtotal, row.currency, row.period, premium);
        if (quote) {
          quote.feesIncluded = false;
          quote.mandatoryFees = vat;
          quote.note = 'TotalPrice excludes VAT';
        }
        if (row.isDocumentRequired || row.warning) {
          return [result(domain, 'restricted', 'registry', 'Documents required or order warning', quote)];
        }
        return [result(domain, premium ? 'premium' : 'available', 'registry', 'Atak registry check', quote)];
      }
      case 'Taken': return [result(domain, 'registered', 'registry', 'Registered name')];
      case 'NotAvailable': return [result(domain, 'restricted', 'registry', 'Registry does not permit registration')];
      case 'NotSupported': return [result(domain, 'unsupported', 'registrar', 'Extension not sold')];
      case 'Unknown': return [result(domain, 'unknown', 'registry', 'Registry gave no answer')];
      default: return [];
    }
  },
  async suggest(query, tlds, limit) {
    const label = query.replace(/\s+/g, '');
    const name = label.includes('.') ? label : label + '.' + tlds[0];
    const data = await json(atakUrl + 'domains/suggestions?domainName=' + encodeURIComponent(name), atakAuth());
    if (!Array.isArray(data)) throw new Error('Invalid Atak suggestions');
    return data.filter(row => typeof row?.domainName === 'string').map(row => row.domainName).slice(0, limit);
  },
  async estimate(tld) {
    const data = await json(atakUrl + 'tlds/' + encodeURIComponent(tld) + '/prices', atakAuth());
    if (data?.tld !== tld || !Array.isArray(data.prices)) return null;
    const records = (type: string) => data.prices.filter((r: Rate) => r?.type === type);
    const price = rates(records('registration'), records('renewal'), records('transfer'));
    return price && { ...price, feesIncluded: false, note: 'Catalog excludes VAT' };
  },
});
