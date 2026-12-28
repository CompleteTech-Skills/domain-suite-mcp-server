import { json, ProviderError, reportPartial } from '../../http.js';
import { defineProvider, money, result, type CheckResult } from '../base.js';
import type { Listing } from '../../types.js';

const headers = () => ({
  Authorization: 'Bearer ' + process.env.DOMAINTOOLBELT_KEY!,
  'DTB-Version': '2026-11-01',
});
const base = 'https://domaintoolbelt.com/v1/';
const day = 86_400_000;
const markets = new Set(['afternic', 'atom', 'dan', 'dynadot', 'dropcatch', 'godaddy', 'namejet', 'sedo', 'spaceship']);

function date(value: unknown) {
  if (typeof value === 'string' && /^\d{4}-\d\d-\d\dT/.test(value) && Number.isFinite(Date.parse(value))) {
    return new Date(value).toISOString();
  }
}

type Operation = 'for-sale' | 'auctions' | 'drops' | 'available-names' | 'name-builder';
async function search(operation: Operation, params: Record<string, string>) {
  const payload = await json(base + operation + '?' + new URLSearchParams(params), { headers: headers() });
  if (!payload?.data) throw new ProviderError('Invalid DomainToolBelt response');
  return payload;
}

export const domainToolbelt = defineProvider({
  id: 'domaintoolbelt', name: 'DomainToolBelt', upstream: 'domaintoolbelt',
  credentials: ['DOMAINTOOLBELT_KEY'], batchSize: 25, metered: true, bulk: false, quotes: true,
  maxRequests: 4, rateLimits: [
    { units: 'requests', limit: 20, windowMs: 60_000 },
    { units: 'requests', limit: 30, windowMs: day },
    { units: 'domains', limit: 50, windowMs: day },
  ],
  notes: ['Credits consumed per name. First 20 rows per list. No bulk copying. Exact term and registry provenance unspecified.'],
  async check(domains) {
    const payload = await json(base + 'availability', {
      method: 'POST', body: JSON.stringify({ domains }), headers: { ...headers(), 'Content-Type': 'application/json' },
    });
    const checkedAt = date(payload.as_of);
    if (!checkedAt || !Array.isArray(payload.data?.domains)) throw new Error('Missing check snapshot');
    return payload.data.domains.flatMap((row: any): CheckResult[] => {
      if (typeof row?.domain !== 'string') return [];
      if (row.status === 'registered' || row.status === 'registered, for sale') {
        return [{ ...result(row.domain, 'registered', 'registrar', 'DomainToolBelt reports registered'), checkedAt }];
      }
      if (row.status !== 'available') return [result(row.domain, 'unknown', 'registrar', 'Unclassified response')];
      const amount = money(row.register_price);
      const quote = amount !== undefined ? {
        currency: typeof row.currency === 'string' ? row.currency : 'UNKNOWN',
        reportedAmount: amount, renewalCost: money(row.renewal_price), note: 'Registration term unspecified.',
      } : undefined;
      return [{ ...result(row.domain, 'available', 'registrar', 'Live check without registry provenance', quote), checkedAt }];
    });
  },
  async suggest(query, tlds, limit) {
    const data = await search('available-names', {
      query, tld: tlds[0], limit: String(Math.min(20, limit)),
    });
    if (!Array.isArray(data.data)) throw new Error('Missing name list');
    const names = new Set<string>();
    const add = (row: any) => { if (typeof row?.domain === 'string') names.add(row.domain); };
    data.data.forEach(add);
    const affix = query.trim().split(/\s+/)[0];
    if (names.size < limit && /^[a-z0-9]{1,10}$/i.test(affix)) {
      const built = await search('name-builder', { tld: tlds[0], affix }).catch(error => {
        if (!names.size) throw error;
        reportPartial('DomainToolBelt name builder could not be queried');
      });
      if (built) {
        for (const key of ['likely_available', 'not_checked']) {
          if (Array.isArray(built.data[key])) built.data[key].forEach(add);
        }
      }
    }
    return [...names].slice(0, limit);
  },
  async resale(query, tlds, limit) {
    if (query.length < 2) throw new ProviderError('Use at least two characters');
    const params: Record<string, string> = { query, limit: String(Math.min(20, limit)) };
    if (tlds.length === 1) params.tld = tlds[0];
    const offers: Listing[] = [];
    for (const operation of ['for-sale', 'auctions', 'drops'] as const) {
      let page;
      try {
        page = await search(operation, params);
        if (!Array.isArray(page.data)) throw new Error('Invalid inventory page');
      } catch (error) {
        if (!offers.length) throw error;
        reportPartial('Could not finish DomainToolBelt inventory search');
        return offers;
      }
      if (page.total > page.data.length) reportPartial('DomainToolBelt only searched the first inventory page');
      for (const row of page.data) {
        if (typeof row?.domain !== 'string') continue;
        offers.push({
          domain: row.domain, upstream: markets.has(row.marketplace) ? row.marketplace : 'domaintoolbelt',
          asOf: date(page.as_of), endsAt: date(row.ends_at),
          kind: operation === 'drops' ? 'expiring' : operation === 'auctions' ? 'auction current or starting price'
            : row.listing === 'buy now' ? 'buy now' : 'listing',
          price: money(operation === 'auctions' ? row.current_bid : row.price),
          currency: typeof row.currency === 'string' && /^[A-Z]{3}$/.test(row.currency) ? row.currency : undefined,
        });
        if (offers.length === limit) return offers;
      }
    }
    return offers;
  },
});
