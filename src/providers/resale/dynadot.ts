import { json, reportPartial } from '../../http.js';
import { normalizeDomain, splitDomain } from '../../domain-utils.js';
import { defineProvider, money } from '../base.js';
import type { Listing } from '../../types.js';

type Item = Record<string, unknown>;

async function page(endpoint: string, params: URLSearchParams, collection: string, exact: boolean): Promise<Item[]> {
  const payload = await json('https://api.dynadot.com/restful/v2/aftermarket/' + endpoint + '?' + params, {
    headers: { Accept: 'application/json', Authorization: 'Bearer ' + process.env.DYNADOT_API_KEY! },
  });
  const data = payload?.data?.[collection];
  if (exact && data === null) return [];
  if (exact && data && typeof data === 'object' && !Array.isArray(data)) return [data];
  if (!Array.isArray(data)) throw new Error('Invalid marketplace response');
  return data;
}

export const dynadot = defineProvider({
  id: 'dynadot-auctions', name: 'Dynadot Aftermarket', upstream: 'dynadot',
  credentials: ['DYNADOT_API_KEY'], batchSize: 1,
  notes: ['Exact marketplace and auction lookups. Keywords filter only the first 99 listings, open auctions and closeouts.'],
  async resale(query, tlds, limit) {
    let exact: string | undefined;
    if (query.includes('.')) exact = normalizeDomain(query);
    const search = query.toLowerCase();
    const found: Listing[] = [];
    const latest = { currency: 'usd', page: '1', page_size: '99' };
    const params = new URLSearchParams(exact ? { currency: 'usd' } : latest);
    const listings = new URLSearchParams(params);
    if (!exact) {
      listings.set('exclude_pending_sale', 'true');
      if (tlds.length) listings.set('tlds', tlds.join(','));
    }
    const sources: [string, string, URLSearchParams, string][] = [
      exact ? ['listings/' + exact, 'listing_item', listings, 'listing']
        : ['listings', 'listing_item_list', listings, 'listing'],
      exact ? ['auctions/' + exact, 'auction_item_details', params, 'auction']
        : ['auctions/open', 'auction_detail_info_list', params, 'auction'],
      ['get_expired_closeout_domains', 'closeout_item_list', new URLSearchParams(latest), 'closeout'],
    ];
    for (const [path, key, filters, kind] of sources) {
      let items: Item[];
      try {
        items = await page(path, filters, key, !!exact && kind !== 'closeout');
      } catch (error) {
        if (!found.length) throw error;
        reportPartial('Could not finish Dynadot ' + kind + ' search');
        return found;
      }
      if (items.length >= 99) reportPartial('Dynadot ' + kind + ' search limited to the first 99 rows');
      for (const item of items) {
        if (!item || item.auction_ended === true || item.is_active === false || item.is_pending_sale_locked === true) continue;
        const raw = item.domain ?? item.domain_name ?? item.domain_name_utf;
        if (typeof raw !== 'string') continue;
        let domain: string;
        try { domain = normalizeDomain(raw); } catch { continue; }
        if (exact ? domain !== exact : !domain.includes(search) && !raw.toLowerCase().includes(search)) continue;
        if (tlds.length && !tlds.includes(splitDomain(domain).tld)) continue;
        const currency = typeof item.currency === 'string' && /^[a-z]{3}$/i.test(item.currency)
          ? item.currency.toUpperCase() : kind === 'listing' ? 'USD' : undefined;
        const end = item.end_time_stamp;
        found.push({
          domain, currency, kind: kind === 'auction' ? 'auction high bid' : kind,
          price: money(item.price ?? item.current_bid_price ?? item.current_price) || undefined,
          renewalCost: money(item.renewal_price),
          endsAt: typeof end === 'number' && end > 1e12 && end < 1e14 ? new Date(end).toISOString() : undefined,
          upstream: item.is_huge_domains === true ? 'hugedomains' : 'dynadot',
        });
        if (found.length === limit) return found;
      }
    }
    return found;
  },
});
