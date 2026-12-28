import { z } from 'zod';
import { normalizeDomain, splitDomain } from '../../domain-utils.js';
import { json, ProviderError, reportPartial } from '../../http.js';
import type { Listing } from '../../types.js';
import { defineProvider } from '../base.js';

const usd = z.number().int().safe().nonnegative();
const Offer = z.object({
  name: z.string(), url: z.string(), price_usd: usd.nullable(), regular_price_usd: usd.optional(),
});
const Options = Offer.extend({
  purchase_options: z.object({
    currency: z.literal('USD'),
    buy_outright: z.object({ total_usd: usd }).nullable(),
    lease_to_own: z.array(z.object({
      months: usd.positive(), total_usd: usd, down_payment_usd: usd, first_payment_usd: usd,
      monthly_payment_usd: usd, final_payment_usd: usd,
    })),
  }),
});

function offer(row: z.infer<typeof Offer>): Listing {
  const domain = normalizeDomain(row.name);
  return {
    domain, price: row.price_usd ?? undefined, regularPrice: row.regular_price_usd, currency: 'USD',
    kind: row.price_usd == null ? 'offer_only' : 'buy_now',
    // Keep only first-party catalog links. Ignore descriptions and use cases.
    url: /^https:\/\/namegarage\.com\/domain\/[a-z0-9.-]+\/?$/i.test(row.url) ? row.url : undefined,
  };
}

const get = (method: string, params: URLSearchParams) =>
  json('https://namegarage.com/api/' + method + '?' + params, { signal: AbortSignal.timeout(6500) });

async function lookup(domain: string): Promise<Listing | null> {
  const payload = await get('purchase-options', new URLSearchParams({ name: domain }));
  if (normalizeDomain(payload?.name) !== domain) throw new Error('Wrong catalog name.');
  if (payload.found === false && payload.domain === null) return null;
  const row = Options.parse(payload.domain);
  const listing = offer(row);
  const options = row.purchase_options;
  if (payload.found !== true || listing.domain !== domain ||
      (options.buy_outright?.total_usd ?? null) !== row.price_usd) throw new Error('Invalid catalog price.');
  listing.leaseToOwn = options.lease_to_own.map(plan => ({
    months: plan.months, total: plan.total_usd, downPayment: plan.down_payment_usd,
    firstPayment: plan.first_payment_usd, monthlyPayment: plan.monthly_payment_usd,
    finalPayment: plan.final_payment_usd,
  }));
  return listing;
}

export const namegarage = defineProvider({
  id: 'namegarage',
  name: 'Namegarage',
  upstream: 'namegarage',
  credentials: [],
  batchSize: 1,
  rateLimits: [{ units: 'requests', limit: 30, windowMs: 60_000 }],
  notes: ['Resale catalog only. Full domains retrieve cash and lease terms plus alternatives.',
    'Check current prices, availability and any additional checkout fees with the seller.'],
  async resale(query, tlds, limit) {
    let name: string | undefined;
    try { name = normalizeDomain(query); } catch { /* keyword search */ }
    if (query.length < 2 || (name ?? query).length > 200) {
      throw new ProviderError('Namegarage supports queries of 2 to 200 characters.');
    }
    const listings: Listing[] = [];
    if (name && (!tlds.length || tlds.includes(splitDomain(name).tld))) {
      const listing = await lookup(name);
      if (listing) listings.push(listing);
      if (listings.length >= limit) return listings;
    }
    const params = new URLSearchParams(name ? { name } : { q: query });
    if (!name && tlds.length === 1) params.set('tld', tlds[0]);
    params.set('limit', String(Math.min(50, limit - listings.length)));
    try {
      const payload = await get(name ? 'alternatives' : 'search', params);
      if (!Array.isArray(payload?.results) || payload.count !== payload.results.length ||
          name && normalizeDomain(payload.name) !== name) throw new Error('Invalid catalog response.');
      if (payload.meaning === 'unavailable') reportPartial('Namegarage returned keyword matches only.');
      const seen = new Set([name]);
      for (const item of payload.results.slice(0, 50)) {
        try {
          const listing = offer(Offer.parse(item));
          if (seen.has(listing.domain) || tlds.length && !tlds.includes(splitDomain(listing.domain).tld)) continue;
          seen.add(listing.domain);
          listings.push(listing);
          if (listings.length >= limit) break;
        } catch { reportPartial('Invalid Namegarage offer omitted.'); }
      }
    } catch (error) {
      if (!listings.length) throw error;
      reportPartial('Namegarage alternatives unavailable.');
    }
    return listings;
  },
});
