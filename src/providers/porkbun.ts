import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { normalizeDomain, splitDomain } from '../domain-utils.js';
import { reportPartial, request } from '../http.js';
import type { Listing, PriceQuote } from '../types.js';
import { defineProvider, money, result, type CheckResult } from './base.js';
import { initialTotal, readPayload, standardRegistration } from './legacy/common.js';

const base = 'https://api.porkbun.com/api/json/v3/';
const credentials = () => ({
  apikey: process.env.PORKBUN_API_KEY!.trim(),
  secretapikey: process.env.PORKBUN_SECRET_API_KEY!.trim(),
});

async function read(path: string, body?: object) {
  const { apikey, secretapikey } = credentials();
  const init: RequestInit = body ? {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ apikey, secretapikey, ...body }),
  } : { headers: { 'X-API-Key': apikey, 'X-Secret-API-Key': secretapikey }, signal: AbortSignal.timeout(6500) };
  const response = await request(base + path, init, path.startsWith('closeout/get/') ? [404] : []);
  const data = await readPayload(response);
  if (response.status === 404 && data?.code === 'CLOSEOUT_NOT_FOUND') return { available: false };
  if (!response.ok || data?.status !== 'SUCCESS' || data.sandbox || response.headers.get('X-Porkbun-Sandbox') === 'true' ||
      response.headers.get('X-Porkbun-Mock') === 'true') {
    throw new Error('Porkbun response failed or contains test data.');
  }
  return data;
}

const Domain = z.object({
  avail: z.enum(['yes', 'no']),
  type: z.string().optional(),
  note: z.string().optional(),
  inYourAccount: z.boolean().optional(),
  aftermarketSearch: z.string().optional(),
  price: z.unknown(),
  regularPrice: z.unknown(),
  minDuration: z.number().int().min(1).max(10).optional(),
  firstYearPromo: z.enum(['yes', 'no']).optional(),
  premium: z.enum(['yes', 'no']).optional(),
  additional: z.object({
    renewal: z.object({ price: z.unknown() }).nullish(),
    transfer: z.object({ price: z.unknown() }).nullish(),
  }).nullish(),
});

function parseCheck(domain: string, entry: unknown): CheckResult {
  const parsed = Domain.safeParse(entry);
  if (!parsed.success) return result(domain, 'failed', 'registry', 'Invalid Porkbun record.');
  const row = parsed.data;
  if (row.inYourAccount || row.aftermarketSearch || /this domain is registered/i.test(row.note ?? '')) {
    if (row.avail !== 'no') return result(domain, 'failed', 'registry', 'Contradictory Porkbun availability fields.');
    return result(domain, 'registered', 'registry', 'Porkbun identified an existing registration.');
  }
  if (/domain is reserved|reserved by the registry/i.test(row.note ?? '')) {
    if (row.avail !== 'no') return result(domain, 'failed', 'registry', 'Contradictory Porkbun availability fields.');
    return result(domain, 'reserved', 'registry', 'Porkbun identified a reservation.');
  }
  if (row.avail === 'no') return result(domain, 'unavailable', 'registry', 'Unavailable at Porkbun.');
  if (row.type && row.type !== 'registration') return result(domain, 'unknown', 'registrar', 'Non-registration price type.');
  const first = money(row.price);
  const regular = money(row.regularPrice);
  // Years after the first are still registrations. A renewal sale does not apply to them.
  const later = row.firstYearPromo === 'yes' ? regular : row.firstYearPromo === 'no' ? first : undefined;
  return result(domain, row.premium === 'yes' ? 'premium' : 'available', 'registry',
    'Porkbun registry availability check.', first == null ? undefined : {
      currency: 'USD', registrationCost: first, feesIncluded: true,
      minimumRegistrationYears: row.minDuration,
      totalInitialCost: initialTotal(first, row.minDuration, later),
      premium: row.premium == null ? undefined : row.premium === 'yes',
      promotion: row.firstYearPromo === 'yes' ? 'First year only' :
        regular != null && regular > first ? 'Registration sale' : undefined,
      renewalCost: money(row.additional?.renewal?.price),
      transferCost: money(row.additional?.transfer?.price),
    });
}

const ListingRow = z.object({
  domain: z.string(),
  price: z.number().int().nonnegative().safe().nullish(),
  saleType: z.enum(['buy_now', 'make_offer', 'auction']).optional(),
  source: z.string().optional(),
  endTime: z.string().datetime().nullish(),
  buyUrl: z.string().optional(),
});
const kinds = { buy_now: 'buy_now', make_offer: 'minimum_offer', auction: 'current_bid' };
const partners = new Set(['afternic', 'sedo', 'atom', 'namebright', 'dax']);

async function filteredMarketplace(query: string, tlds: string[], limit: number): Promise<Listing[]> {
  // Aggregate search lacks the SLD include/exclude grammar. In this API
  // filtered mode caps the response at 1000 and price is in dollars.
  const params = new URLSearchParams({ query });
  for (const tld of tlds) params.append('tlds[]', tld);
  const data = await read('marketplace/getAll?' + params);
  if (data.filtered !== true || !Array.isArray(data.domains)) throw new Error('Invalid Porkbun Marketplace response.');
  const offers: Listing[] = [];
  for (const row of data.domains.slice(0, 1000)) {
    if (typeof row?.domain !== 'string') continue;
    offers.push({ domain: row.domain, price: money(row.price), currency: 'USD', kind: 'marketplace_listing' });
    if (offers.length >= limit) break;
  }
  return offers;
}

const Closeout = ListingRow.extend({
  price: z.number().int().nonnegative().safe(),
  renewalPrice: z.number().int().nonnegative().safe(),
  totalPrice: z.number().int().nonnegative().safe(),
  localDomain: z.boolean(),
});

async function exactCloseout(domain: string): Promise<Listing[]> {
  const payload = await read('closeout/get/' + domain);
  if (payload.available === false) return [];
  const parsed = Closeout.safeParse(payload.closeout);
  if (payload.available !== true || !parsed.success || normalizeDomain(parsed.data.domain) !== domain ||
      parsed.data.totalPrice !== parsed.data.price + parsed.data.renewalPrice) {
    throw new Error('Invalid closeout response.');
  }
  const { totalPrice, localDomain, renewalPrice, endTime } = parsed.data;
  return [{
    domain, currency: 'USD', price: totalPrice / 100, endsAt: endTime ?? undefined,
    ...(localDomain
      ? { kind: 'closeout_including_renewal', renewalCost: renewalPrice / 100 }
      : { kind: 'closeout_including_transfer', transferCost: renewalPrice / 100 }),
  }];
}

async function listings(path: 'aftermarket' | 'closeout', params: URLSearchParams): Promise<Listing[]> {
  const data = await read(`${path}/search?${params}`);
  const closeout = path === 'closeout';
  const rows = closeout ? data.closeouts : data.listings;
  if (!Array.isArray(rows)) throw new Error('Unexpected Porkbun listings.');
  if (data.sourcesUnavailable?.length) reportPartial('One or more Porkbun marketplaces did not respond.');
  if (!closeout && data.exactMatch) rows.unshift(data.exactMatch);
  const found = new Map<string, Listing>();
  for (const entry of rows) {
    const parsed = ListingRow.safeParse(entry);
    if (!parsed.success || found.has(parsed.data.domain)) continue;
    const { saleType, source, domain, endTime, buyUrl, price } = parsed.data;
    if (!closeout && !saleType) continue;
    found.set(domain, {
      domain, currency: 'USD', price: price == null ? undefined : price / 100,
      minimumOffer: saleType === 'make_offer' && price != null ? price / 100 : undefined,
      upstream: source && partners.has(source) ? source : 'porkbun',
      kind: closeout ? 'closeout_excluding_renewal_or_transfer' : kinds[saleType!],
      endsAt: endTime ?? undefined,
      url: buyUrl === `https://porkbun.com/checkout/search?q=${domain}` ? buyUrl : undefined,
    });
  }
  return Array.from(found.values());
}

function canRegister(quote: PriceQuote) {
  return standardRegistration(quote, 'porkbun') && quote.totalInitialCost! <= 100;
}

export const porkbun = defineProvider({
  id: 'porkbun',
  name: 'Porkbun',
  upstream: 'porkbun',
  credentials: ['PORKBUN_API_KEY', 'PORKBUN_SECRET_API_KEY'],
  batchSize: 25,
  publicEstimate: true,
  estimateCacheMs: 3_600_000,
  quotes: true,
  rateLimits: [
    { units: 'domains', limit: 200, windowMs: 60_000 },
    { units: 'domains', limit: 1000, windowMs: 10_800_000 },
    { units: 'requests', limit: 20, windowMs: 60_000 },
  ],
  notes: ['Keyless TLD estimates. Read keys are required for exact checks and aftermarket searches.',
    'Use +include and -exclude for Porkbun Marketplace only. Other keyword searches include partners and closeouts.',
    'Aftermarket prices can be offers or bids. Only exact closeout lookups include the required additional year.'],
  async estimate(tld) {
    // Send no keys or domain labels for public pricing.
    const response = await request(base + 'pricing/get', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ tlds: [tld] }),
    }, [400]);
    const data = await readPayload(response);
    if (response.status === 400 && data?.code === 'INVALID_TLD') return null;
    if (!response.ok || data?.status !== 'SUCCESS') throw new Error('Invalid Porkbun price list.');
    const price = data.pricing?.[tld];
    const registrationCost = money(price?.registration);
    if (registrationCost == null) return null;
    const coupon = price.coupons?.registration;
    return {
      currency: 'USD', registrationCost, feesIncluded: true,
      renewalCost: money(price.renewal), transferCost: money(price.transfer),
      promotion: coupon?.type === 'amount' && money(coupon.amount) != null ?
        `Optional registration coupon for ${money(coupon.amount)} USD off, not applied` : undefined,
      note: 'Public non-premium catalog price per year.',
    };
  },
  async check(domains) {
    const data = await read('domain/checkDomain', { domains });
    if (!data.domains || typeof data.domains !== 'object' || Array.isArray(data.domains)) {
      throw new Error('Invalid Porkbun bulk response.');
    }
    const checks = Object.entries(data.domains).map(([name, value]) => parseCheck(name, value));
    for (const name of Array.isArray(data.unresolved) ? data.unresolved : []) {
      if (typeof name === 'string') checks.push(result(name, 'failed', 'registry', 'Registry did not respond.'));
    }
    for (const entry of Array.isArray(data.invalid) ? data.invalid : []) {
      if (typeof entry?.domain === 'string') checks.push(result(entry.domain, 'unsupported', 'registrar', 'Cannot check at Porkbun.'));
    }
    return checks;
  },
  async resale(query, tlds, limit) {
    if (/(?:^|\s)[+-]\S/.test(query)) return filteredMarketplace(query, tlds, limit);
    let exact: string | undefined;
    try { exact = normalizeDomain(query); } catch { /* keyword search */ }
    if (exact && tlds.length && !tlds.includes(splitDomain(exact).tld)) return [];
    const params = new URLSearchParams({ query: exact ?? query, limit: String(Math.min(200, limit)) });
    if (tlds.length === 1) params.set('tld', tlds[0]);
    // Keep both sources inside one HTTP concurrency slot. A partial failure
    // still returns names from the other inventory.
    const market = await listings('aftermarket', params).catch(() => null);
    const expiring = await (exact ? exactCloseout(exact) : listings('closeout', params))
      .catch(error => { if (!market) throw error; return null; });
    if (!market || !expiring) reportPartial('One Porkbun resale inventory did not respond.');
    if (exact && expiring?.length) return expiring.concat(market ?? []);
    // Include expiring inventory even when the aftermarket fills a page.
    const combined: Listing[] = [];
    for (let i = 0; i < limit; i++) {
      if (market?.[i]) combined.push(market[i]);
      if (expiring?.[i]) combined.push(expiring[i]);
    }
    return combined;
  },
  canRegister,
  async register(domain, quote, mode) {
    if (mode !== 'live' || !canRegister(quote)) throw new Error('Unsupported Porkbun registration.');
    const cost = Math.round(quote.totalInitialCost! * 100);
    const response = await request(base + `domain/create/${encodeURIComponent(domain)}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() },
      body: JSON.stringify({ ...credentials(), cost, agreeToTerms: 'yes' }),
    }, [], { retry: false });
    const data = await readPayload(response);
    const success = data?.status === 'SUCCESS' && !data.sandbox && data.domain === domain && data.cost === cost;
    return {
      registrar: 'porkbun', mode, liveAttempted: true, success,
      requestSummary: { domain, registrar: 'porkbun', purchaseMode: mode, costInCents: cost, years: quote.minimumRegistrationYears },
      response: { note: success ? 'Registration completed.' : 'Verify the order status in Porkbun before taking further action.' },
    };
  },
});
