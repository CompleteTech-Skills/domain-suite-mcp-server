import { z } from 'zod';
import { normalizeDomain, splitDomain } from '../../domain-utils.js';
import { json, reportPartial } from '../../http.js';
import { defineProvider, result, type CheckResult } from '../base.js';

const amount = z.number().finite().nonnegative();
const years = z.number().int().positive();
const registrar = z.string().regex(/^[a-z0-9][a-z0-9.-]{0,62}$/i);
const timestamp = z.string().datetime({ offset: true });
const date = z.string().date();
const cash = z.object({ amount, currency: z.string().regex(/^[A-Z]{3}$/) });
const tablePrice = z.object({price: cash, promo: z.boolean(), promo_limited: z.boolean().optional()});
const benchCatalog = z.object({
  registrar: z.object({ id: registrar }), tld: z.string(), observed_at: timestamp,
  register: tablePrice, renew: tablePrice.nullish(), transfer: tablePrice.nullish(),
  min_years: years.nullish(), stale: z.literal(false),
  totals: z.object({start: z.literal('register'), first_payment: cash}).nullish(),
  includes: z.object({icann_fee: z.boolean().nullable()}).optional(),
});

const benchOffer = z.object({
  registrar: z.object({ id: registrar }), observed_at: timestamp,
  register: cash, renew: cash.nullish(), first_payment: cash.nullish(),
  min_years: years.nullish(), promo_first_year: z.boolean(),
});

const benchRow = z.object({
  domain: z.string(), ascii: z.string().nullish(),
  status: z.enum(['available', 'registered', 'pending_delete', 'redemption', 'unsupported', 'invalid', 'unknown']),
  source: z.enum(['whois', 'rdap', 'dns', 'policy', 'none']), cached: z.boolean(),
  checked_at: timestamp.nullish(), cheapest: z.unknown(),
});

function benchCheck(value: unknown): CheckResult[] {
  const parsed = benchRow.safeParse(value);
  if (!parsed.success) return []; // the batch matcher flags invalid or omitted names
  const row = parsed.data;
  if (row.ascii != null) {
    try { if (normalizeDomain(row.domain) !== normalizeDomain(row.ascii)) return []; }
    catch { return []; }
  }
  const offer = benchOffer.safeParse(row.cheapest).data;
  const evidence = row.source === 'whois' || row.source === 'rdap' || row.source === 'dns'
    ? row.source : 'indexed';
  const registered = ['registered', 'pending_delete', 'redemption'].includes(row.status)
    && (evidence === 'whois' || evidence === 'rdap') && (!row.cached || row.checked_at);
  const status = registered ? 'registered' : row.status === 'invalid' ? 'failed'
    : row.status === 'unsupported' ? 'unsupported' : 'unknown';
  const check = result(row.ascii ?? row.domain, status, evidence,
    `TLD Bench reports ${row.status} via ${row.source}. Missing records do not prove registrability.`,
    offer && {
      exact: false, seller: offer.registrar.id, currency: offer.register.currency, registrationCost: offer.register.amount,
      renewalCost: offer.renew?.currency === offer.register.currency ? offer.renew.amount : undefined,
      minimumRegistrationYears: offer.min_years ?? undefined,
      totalInitialCost: offer.first_payment?.currency === offer.register.currency ? offer.first_payment.amount : undefined,
      promotion: offer.promo_first_year ? 'First-year promotion' : undefined,
      note: `TLD Bench standard price at ${offer.registrar.id} observed ${offer.observed_at}. Premium prices may differ.`,
    });
  return [{ ...check, checkedAt: row.checked_at ?? undefined }];
}

function benchPost(path: 'availability' | 'suggest', body: object) {
  return json('https://tldbench.com/v1/' + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
}

export const bench = defineProvider({
  id: 'tldbench', name: 'TLD Bench', upstream: 'tldbench', batchSize: 50, suggestCost: true,
  credentials: [], estimateCacheMs: 300_000,
  rateLimits: [
    { units: 'domains', limit: 60, windowMs: 60_000 },
    { units: 'requests', limit: 120, windowMs: 60_000 },
  ],
  notes: ['Cached RDAP and WHOIS. Estimated retail prices may include first-year promotions.'],
  async check(domains) {
    const response = await benchPost('availability', { domains, mode: 'precise', with_prices: true });
    return z.array(z.unknown()).parse(response?.results).flatMap(benchCheck);
  },
  async estimate(tld) {
    const data = await json('https://tldbench.com/v1/tlds/' + tld + '/prices');
    if (data?.tld !== tld || !Array.isArray(data.offers)) throw new Error('Invalid TLD catalog');
    for (const item of data.offers) {
      const row = benchCatalog.safeParse(item).data;
      if (!row || row.tld !== tld || row.register.promo_limited) continue;
      const {currency, amount: registrationCost} = row.register.price;
      return { currency, registrationCost, seller: row.registrar.id, minimumRegistrationYears: row.min_years ?? undefined,
        renewalCost: row.renew?.price.currency === currency ? row.renew.price.amount : undefined,
        transferCost: row.transfer?.price.currency === currency ? row.transfer.price.amount : undefined,
        totalInitialCost: row.totals?.first_payment.currency === currency ? row.totals.first_payment.amount : undefined,
        feesIncluded: row.includes?.icann_fee === false ? false : undefined,
        promotion: row.register.promo ? 'Standard promotion' : undefined,
        note: `TLD Bench retail catalog from ${row.observed_at}. ICANN fee included: ${row.includes?.icann_fee ?? 'unknown'}.` };
    }
    return null;
  },
  async suggest(query, tlds, limit) {
    const keywords = query.trim().split(/\s+/).filter(k => k.length <= 40).slice(0, 10);
    if (!keywords.length) return [];
    if (tlds.length > 10) reportPartial('TLD Bench suggestions accept ten extensions.');
    const response = await benchPost('suggest', {
      keywords, tlds: tlds.slice(0, 10), limit: Math.min(limit, 50),
    });
    return z.array(z.object({domain: z.string()})).parse(response?.suggestions).map(r => r.domain);
  },
});

// TLD Expert's sweep accepts one base label. The domains in an arbitrary
// shortlist must be grouped before sending the requested extensions.
const expertOffer = z.object({
  y1: amount, renewal: amount, checkedAt: date, registrar, minYears: years.optional(),
  checkout: amount.optional(), source: z.enum(['table', 'registrar']), premium: z.boolean().optional(),
});
const expertRetail = z.object({
  reg: registrar, y1: amount, rn: amount, checked: date, minYears: years.optional(), checkout: amount.optional(),
});
const expertRow = z.object({
  domain: z.string(), tld: z.string(),
  verdict: z.enum(['available', 'premium', 'taken', 'likely', 'unknown', 'invalid-tld', 'closed', 'restricted']),
  retry: z.boolean().optional(), reason: z.string().optional(), offer: z.unknown(),
  confidence: z.object({ registrars: z.number().int().nonnegative().optional() }).optional(),
});

function expertCheck(value: unknown): CheckResult[] {
  const parsed = expertRow.safeParse(value);
  if (!parsed.success) return [];
  const { domain, tld, verdict, retry, reason, confidence, offer } = parsed.data;
  try { if (splitDomain(domain).tld !== tld) return []; } catch { return []; }
  const price = expertOffer.safeParse(offer).data;
  const affirmative = (verdict === 'available' || verdict === 'premium')
    && (confidence?.registrars ?? 0) > 0;
  const status = retry ? 'failed' : affirmative ? verdict
    : verdict === 'taken' ? (reason === 'reserved' ? 'reserved' : 'unavailable')
    : verdict === 'invalid-tld' ? 'unsupported'
    : verdict === 'closed' || verdict === 'restricted' ? 'restricted' : 'unknown';
  return [result(domain, status, affirmative ? 'registry' : 'registrar',
    `tld.expert verdict ${verdict}. https://tld.expert/${tld}`,
    !retry && price && (price.premium === undefined || price.premium === (verdict === 'premium'))
      && (verdict === 'available' || verdict === 'premium') ? {
      currency: 'USD', seller: price.registrar, premium: verdict === 'premium',
      exact: price.source === 'registrar' && affirmative && price.checkedAt === new Date().toISOString().slice(0,10),
      registrationCost: price.y1, renewalCost: price.renewal, minimumRegistrationYears: price.minYears,
      totalInitialCost: price.checkout,
      note: `https://tld.expert/${tld} · ${price.registrar} · checked ${price.checkedAt}`,
    } : undefined)];
}

export const expert = defineProvider({
  id: 'tld-expert', name: 'tld.expert', upstream: 'tld-expert', credentials: [], batchSize: 40,
  suggestionCredit: domain => 'https://tld.expert/' + splitDomain(domain).tld,
  estimateCacheMs: 300_000, quotes: true, bulk: false,
  rateLimits: [{ units: 'domains', limit: 60, windowMs: 60_000 }],
  notes: ['No inventory harvesting. Quote the registrar, renewal, date and tld.expert source together.',
    'Resale requires a full domain and a listed marketplace signal. Parking alone is omitted.'],
  async check(domains) {
    const groups = new Map<string, string[]>();
    for (const domain of domains) {
      const { sld, tld } = splitDomain(domain);
      groups.set(sld, [...(groups.get(sld) ?? []), tld]);
    }
    const output: CheckResult[] = [];
    for (const [name, tlds] of groups) {
      const single = tlds.length === 1;
      const params: Record<string, string> = single ? { domain: name + '.' + tlds[0] } : { name, tlds: tlds.join(',') };
      try {
        const data = await json('https://tld.expert/api/check?' + new URLSearchParams(params));
        const rows = single ? [data] : z.array(z.unknown()).parse(data?.rows);
        output.push(...rows.flatMap(expertCheck).filter(row => splitDomain(row.domain).sld === name));
      } catch (error) {
        if (groups.size === 1) throw error;
        reportPartial('A tld.expert group could not be checked.');
      }
    }
    return output;
  },
  async estimate(tld) {
    const data = await json('https://tld.expert/api/prices?' + new URLSearchParams({ tld }));
    if (data?.tld !== tld) throw new Error('Mismatched retail price table');
    const entry = expertRetail.safeParse(data.best_direct_buy).data;
    if (!entry) return null;
    return { currency: 'USD', registrationCost: entry.y1, renewalCost: entry.rn,
      seller: entry.reg, minimumRegistrationYears: entry.minYears, totalInitialCost: entry.checkout,
      note: `https://tld.expert/${tld} · ${entry.reg} · checked ${entry.checked}` };
  },
  async suggest(query) {
    const data = await json('https://tld.expert/api/suggest?' + new URLSearchParams({ q: query }));
    return z.array(z.object({domain: z.string()})).parse(data?.rows).map(r => r.domain);
  },
  async resale(query) {
    let domain;
    try { domain = normalizeDomain(query); } catch { return []; }
    const data = await json('https://tld.expert/api/check?' + new URLSearchParams({ domain, registration: '1' }));
    if (normalizeDomain(data?.domain) !== domain) throw new Error('Mismatched listing');
    if (data.verdict !== 'taken' || data.registration?.forSale?.claim !== 'listed') return [];
    if (normalizeDomain(data.registration.domain) !== domain) throw new Error('Mismatched registry record');
    const sale = data.registration.forSale;
    const price = cash.safeParse(sale.askingPrice).data;
    return [{ domain, kind: 'listed lander', price: price?.amount, currency: price?.currency,
      upstream: registrar.safeParse(sale.key).data, asOf: timestamp.safeParse(sale.checkedAt).data }];
  },
});

const mathRow = z.object({
  registration: amount, renewal: amount, transfer: amount.nullish(), minYears: years, upfront: amount,
  fetchedAt: timestamp, promo: z.boolean(), registrar,
});

export const math = defineProvider({
  id: 'tldmath', name: 'TLDMath', upstream: 'tldmath', credentials: [], batchSize: 1,
  estimateCacheMs: 3_600_000, notes: ['First priced row ranked by TLDMath over two years.'],
  async estimate(tld) {
    const data = await json('https://www.tldmath.com/api/tld/' + tld);
    if (data?.tld !== tld || !Array.isArray(data.rows)) throw new Error('Invalid TLD price response');
    if (!data.rows.length) return null;
    const row = mathRow.parse(data.rows[0]);
    return { currency: 'USD', seller: row.registrar, registrationCost: row.registration, renewalCost: row.renewal,
      minimumRegistrationYears: row.minYears, totalInitialCost: row.upfront, transferCost: row.transfer ?? undefined,
      promotion: row.promo ? 'TLDMath flags a high renewal increase' : undefined,
      note: `https://www.tldmath.com · ${row.registrar} · observed ${row.fetchedAt}.` };
  },
});
