import { z } from 'zod';
import { normalizeDomain, splitDomain } from '../../domain-utils.js';
import { fresh } from '../../evidence.js';
import { json, reportPartial } from '../../http.js';
import { defineProvider, result, type CheckResult } from '../base.js';
import type { Listing } from '../../types.js';

const name = z.string().min(1).max(254);
const seller = z.string().regex(/^[a-z0-9 ._&-]{1,80}$/i).catch('other');
const amount = z.number().finite().nonnegative().nullish();
const timestamp = z.string().datetime({ offset: true });
const ideas = z.array(z.object({ domain: name }));
const auth = () => ({ Authorization: 'Bearer ' + process.env.UIDOMAINS_API_KEY });
const ui = 'https://www.uidomains.com/api/v1/';
const keyword = (query: string) => z.string().regex(/^[a-z0-9-]{1,63}$/).parse(query.toLowerCase().replace(/\s+/g, ''));

export const uidomains = defineProvider({
  id: 'uidomains', name: 'UI Domains', upstream: 'uidomains', credentials: ['UIDOMAINS_API_KEY'], batchSize: 25,
  rateLimits: [{ units: 'requests', limit: 60, windowMs: 3_600_000 }, { units: 'requests', limit: 500, windowMs: 86_400_000 }],
  notes: ['Free keyword research is limited to five requests a day. Drop Watch is a nightly forecast for .com.'],
  async check(domains) {
    const data = await json(ui + 'domains/availability', {
      method: 'POST', headers: { ...auth(), 'Content-Type': 'application/json' }, body: JSON.stringify({ domains }),
    });
    return z.array(z.object({ domain: name, available: z.boolean() })).max(25).parse(data?.data)
      .map(r => result(r.domain, r.available ? 'unknown' : 'unavailable', 'indexed', 'Cached inventory only'));
  },
  async suggest(query, tlds, limit) {
    const reply = await json(ui + 'keywords/' + keyword(query) + '/extensions?include=ideas', { headers: auth() });
    const { openExactNames, ideas: variations } = z.object({ openExactNames: ideas, ideas }).parse(reply?.data);
    return [...openExactNames, ...variations].map(i => i.domain).filter(d => tlds.includes(splitDomain(d).tld)).slice(0, limit);
  },
  async resale(query, tlds, limit) {
    if (tlds.length && !tlds.includes('com')) return [];
    const reply = await json(ui + 'drop-watch?list=dropping', { headers: auth() });
    const rows = z.array(z.object({
      domain: name, stage: z.enum(['open', 'pending_delete', 'redemption', 'expired', 'caught']),
      dropDay: z.string().date().nullish(),
    })).parse(reply?.data);
    return rows.filter(r => r.stage !== 'open' && r.stage !== 'caught' && r.domain.includes(query.toLowerCase()))
      .slice(0, limit).map(r => ({ domain: r.domain, kind: 'forecast-' + r.stage, endsAt: r.dropDay ?? undefined }));
  },
});

const cheap = 'https://www.cheapest.domains/api/v1/';
// A partial 200 can carry its own retry delay independently of HTTP 429.
let batchPausedUntil = 0;
const cents = z.number().int().nonnegative().safe().transform(c => c / 100);
const availability = z.object({
  domain: name, status: z.enum(['available', 'unavailable', 'premium', 'unknown', 'unsupported']),
  availability: z.enum(['available', 'unavailable', 'unknown']).optional(), premium: z.boolean().nullish(),
  provider: z.object({ id: z.string().regex(/^[a-z0-9._-]{1,45}$/).catch('unknown') }),
  checkedAt: timestamp.nullable(), expiresAt: timestamp.nullable(),
});

export const cheapest = defineProvider({
  id: 'cheapest-domains', name: 'Cheapest Domains', credentials: [], batchSize: 20, bulk: false,
  upstream: 'cloudflare', maxRequests: 8, concurrency: 1,
  rateLimits: [{ units: 'requests', limit: 10, windowMs: 60_000 }, { units: 'requests', limit: 300, windowMs: 86_400_000 }],
  notes: ['Batch checks one label across up to twenty TLDs. No IDNs or multipart suffixes.'],
  async check(domains) {
    const rows: CheckResult[] = [];
    const groups = new Map<string, string[]>();
    for (const domain of domains) {
      const { sld, tld } = splitDomain(domain);
      if (tld.includes('.') || sld.startsWith('xn--') || tld.startsWith('xn--')) {
        rows.push(result(domain, 'unsupported', 'registrar', 'ASCII label and single suffix required'));
      } else groups.set(sld, [...groups.get(sld) ?? [], tld]);
    }
    // Each API call is one label, grouped by suffix. Only four lookup admissions per burst.
    for (const [sld, tlds] of [...groups].slice(0, 4)) {
      if (Date.now() < batchPausedUntil) {
        reportPartial('Cheapest Domains availability temporarily rate limited.');
        break;
      }
      const params = new URLSearchParams({ name: sld, tlds: tlds.join(',') });
      const data = z.object({ results: z.array(availability).max(20), error: z.object({
        retryAfterSeconds: z.number().nonnegative(),
      }).optional() }).parse(await json(cheap + 'availability-batch?' + params));
      for (const row of data.results) {
        if (splitDomain(row.domain).sld !== sld) continue;
        const current = row.checkedAt && fresh(row.checkedAt) && row.expiresAt && Date.parse(row.expiresAt) > Date.now();
        const status = row.status === 'unsupported' ? 'unsupported' : !current ? 'unknown' :
          row.availability === 'available' && ['available', 'premium'].includes(row.status) ? row.premium ? 'premium' : 'available' :
            row.availability === 'unavailable' ? 'unavailable' : 'unknown';
        rows.push({ ...result(row.domain, status, current ? 'registry' : 'indexed',
          'Cheapest Domains comparison. Availability and premium tier are independent.'),
          upstream: row.provider.id, checkedAt: row.checkedAt ?? undefined });
      }
      if (data.error) {
        batchPausedUntil = Math.max(batchPausedUntil, Date.now() + data.error.retryAfterSeconds * 1_000);
        reportPartial('Upstream fallback paused. Retry in ' + data.error.retryAfterSeconds + ' seconds.');
        break;
      }
    }
    return rows;
  },
  async estimate(tld) {
    if (tld.includes('.') || tld.startsWith('xn--')) return null;
    const data = await json(cheap + 'tlds/' + tld + '?sort=registration&includeStale=false&limit=20');
    const offers = z.object({ currency: z.literal('USD'), offers: z.array(z.object({
      tld: z.literal(tld), registrarName: seller, currency: z.literal('USD'), stale: z.boolean(),
      registrationCents: cents, renewalCents: cents.nullable(), transferCents: cents.optional(),
      registrationTermCents: cents.optional(), renewalTermCents: cents.optional(),
      regularRegistrationCents: cents.optional(), regularRenewalCents: cents.optional(),
      minimumTermYears: z.number().int().positive(), pricingBasis: z.enum(['sampled_standard', 'sampled_api']).optional(),
      taxExcluded: z.boolean().optional(), fetchedAt: timestamp.nullish(), originalCurrency: z.string().optional(),
    })).max(20) }).parse(data).offers;
    return offers.filter(o => !o.stale && !o.originalCurrency).map(o => ({
      seller: o.registrarName, currency: o.currency, minimumRegistrationYears: o.minimumTermYears,
      registrationCost: o.registrationCents, renewalCost: o.renewalCents ?? undefined, transferCost: o.transferCents,
      totalInitialCost: o.registrationTermCents, renewalTermCost: o.renewalTermCents,
      promotion: o.regularRegistrationCents || o.regularRenewalCents ? 'Promotional price' : undefined,
      note: [o.pricingBasis ?? 'Published list price', o.fetchedAt, o.taxExcluded && 'Excludes tax'].filter(Boolean).join(' · '),
    }));
  },
});

const uniqueBase = 'https://api.unique.domains/v1/';
const uniqueEntry = z.object({
  name, tracked: z.boolean(), status: z.enum(['free', 'free_premium', 'for_sale', 'at_auction', 'expiring', 'expired',
    'redemption', 'pending_delete', 'parked', 'in_use', 'registered', 'not_checked', 'not_covered', 'not_a_name']).optional(),
  price: z.object({
    kind: z.enum(['registry', 'premium', 'aftermarket', 'backorder']).nullish(),
    firstYear: amount, renewal: amount, transfer: amount, registrar: seller.nullish(), isPromo: z.boolean().nullish(),
  }).optional(),
});
function observation(row: z.infer<typeof uniqueEntry>): CheckResult {
  const p = row.price;
  const status = row.status === 'not_covered' ? 'unsupported' : !row.tracked || !row.status ||
    ['free', 'free_premium', 'not_checked', 'not_a_name'].includes(row.status) ? 'unknown' : 'unavailable';
  return result(row.name, status, 'indexed', 'Unique Domains inventory status only',
    !row.tracked || !p || !['registry', 'premium'].includes(p.kind ?? '') || p.firstYear == null ? undefined : {
      seller: p.registrar ?? undefined, currency: 'USD', registrationCost: p.firstYear,
      renewalCost: p.renewal ?? undefined, transferCost: p.transfer ?? undefined, premium: p.kind === 'premium',
      promotion: p.isPromo ? 'Catalog promotion' : undefined, exact: false,
    });
}

async function uniqueListings(query: string, tlds: string[], limit: number, keyed: boolean): Promise<Listing[]> {
  if (query.includes('.')) {
    const domain = normalizeDomain(query);
    const reply = await json(uniqueBase + 'names/' + domain + '/auction');
    const data = z.object({ bid: amount, endsAt: timestamp, currency: z.enum(['USD', 'GBP']), venue: seller })
      .nullable().parse(reply?.data);
    return data ? [{ domain, kind: 'auction', upstream: data.venue, price: data.bid ?? undefined,
      currency: data.currency, endsAt: data.endsAt }] : [];
  }
  const params = new URLSearchParams({ status: 'resell,expiring,expired', limit: keyed ? String(limit) : '20' });
  if (tlds.length) params.set('ending', tlds.join(','));
  if (keyed) params.set('contains', query);
  const reply = await json(uniqueBase + 'domains?' + params, keyed ? { headers: investorHeaders() } : {});
  const data = z.array(z.object({
    name, status: z.enum(['resell', 'expiring', 'expired']), price: amount, renewal: amount,
    priceKind: z.enum(['registration', 'premium', 'marketplace', 'auction', 'backorder']).nullable(),
  })).max(100).parse(reply?.data);
  if (!keyed) reportPartial('Public catalog limited to one page of 20 names');
  return data.filter(r => r.name.includes(query.toLowerCase())).slice(0, limit).map(r => ({
    domain: r.name, kind: r.priceKind ?? r.status, currency: 'USD', price: r.price ?? undefined,
    renewalCost: r.renewal ?? undefined,
  }));
}

export const unique = defineProvider({
  id: 'unique-domains', name: 'Unique Domains', upstream: 'unique-domains', credentials: [], batchSize: 1, estimates: true,
  notes: ['Public catalog snapshot limited to one page. Exact auction lookup for a full name.'],
  async check([domain]) {
    const reply = await json(uniqueBase + 'names/' + domain);
    return [observation(uniqueEntry.parse(reply?.data))];
  },
  async suggest(query, tlds, limit) {
    const word = keyword(query);
    const reply = await json(uniqueBase + 'words/' + word + '/endings');
    const data = z.object({ availableOn: z.array(z.string()).nullable() }).parse(reply?.data);
    return (data.availableOn ?? []).filter(tld => tlds.includes(tld)).slice(0, limit).map(tld => word + '.' + tld);
  },
  async resale(query, tlds, limit) { return uniqueListings(query, tlds, limit, false); },
});

const investorHeaders = () => ({ Authorization: 'Bearer ' + process.env.UNIQUE_DOMAINS_KEY });
export const investor = defineProvider({
  id: 'unique-domains-investor', name: 'Unique Domains Investor', upstream: 'unique-domains',
  credentials: ['UNIQUE_DOMAINS_KEY'], batchSize: 100, estimates: true, metered: true, maxRequests: 1,
  notes: ['Billed per submitted name. Single-name requests consume the live allocation.'],
  async check(names) {
    const batch = names.length > 1;
    const data = await json(uniqueBase + (batch ? 'names/batch' : 'names/' + names[0] + '/check'), {
      method: 'POST', headers: { ...investorHeaders(), 'Content-Type': 'application/json' },
      body: JSON.stringify(batch ? { names } : { blocks: ['availability', 'registry', 'prices'] }),
    });
    if (!batch && data?.data?.checked !== true) reportPartial('Live check incomplete. Results reflect saved data only.');
    return z.array(uniqueEntry).max(100).parse(batch ? data?.data : [data?.data]).map(observation);
  },
  async resale(query, tlds, limit) { return uniqueListings(query, tlds, limit, true); },
});
