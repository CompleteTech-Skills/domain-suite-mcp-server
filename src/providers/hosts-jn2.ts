import { z } from 'zod';
import { json } from '../http.js';
import type { Price } from '../types.js';
import { defineProvider, money, result, type CheckResult, type SearchProvider } from './base.js';

const base = 'https://api.nextname.nl/v2/';
const headers = () => ({ Authorization: 'Bearer ' + process.env.NEXTNAME_API_KEY });
const envelope = z.object({ data: z.array(z.unknown()) });
const amount = z.union([z.string(), z.number()]).transform(money);
const currency = z.string().regex(/^[a-z]{3}$/i).transform(s => s.toUpperCase());
const premiumPrice = z.object({ price: amount, currency });
const availability = z.object({
  domain_name: z.string(), status: z.enum(['free', 'registered', 'reserved', 'error']),
  premium_domain: z.boolean().optional(), premium_price: z.unknown(),
});

// The table describes an array with a type field. The official full example
// uses an object keyed by operation. Neither documents the premium term.
function premiumQuote(raw: unknown): Price | undefined {
  const entries = Array.isArray(raw)
    ? raw.map(row => [row?.type, row] as const)
    : raw && typeof raw === 'object' ? Object.entries(raw) : [];
  const values = new Map<string, { currency: string; price: number }>();
  for (const [type, item] of entries) {
    const op = type === 'registration' ? 'register' : type;
    if (!['register', 'renew', 'transfer'].includes(op)) continue;
    const row = premiumPrice.safeParse(item);
    if (!row.success || row.data.price === undefined || values.has(op)) return;
    values.set(op, { currency: row.data.currency, price: row.data.price });
  }
  const offer = values.get('register');
  if (!offer) return;
  const related = (type: string) => {
    const other = values.get(type);
    return other?.currency === offer.currency ? other.price : undefined;
  };
  return { currency: offer.currency, reportedAmount: offer.price, premium: true,
    renewalTermCost: related('renew'), transferCost: related('transfer'),
    note: 'Premium amounts. Term and tax inclusion unknown.' };
}

function checkResult(raw: unknown): CheckResult[] {
  const parsed = availability.safeParse(raw);
  if (!parsed.success) return [];
  const { domain_name: domain, status, premium_domain: premium, premium_price: pricing } = parsed.data;
  switch (status) {
    case 'registered': return [result(domain, status, 'registrar', 'NextName reports an existing registration.')];
    case 'reserved': return [result(domain, status, 'registry', 'Registry reservation reported by NextName.')];
    case 'error': return [result(domain, 'failed', 'registrar', 'NextName could not check this domain.')];
    case 'free':
      if (premium === undefined || (!premium && pricing != null)) return [];
      return [result(domain, premium ? 'premium' : 'available', 'registrar',
        'NextName reports the name free. Registry freshness is undocumented.',
        premium ? premiumQuote(pricing) : undefined)];
  }
}

const term = z.object({ period: z.number().int().positive(), currency });
const standard = term.extend({ register: amount, renew: amount.optional(), transfer: amount.optional() });
const promotion = term.extend({
  types: z.array(z.string()), price: amount, date_start: z.string().datetime({ offset: true }),
  date_end: z.string().datetime({ offset: true }),
});
const catalog = z.object({ tld: z.string(), pricing_standard: z.array(z.unknown()),
  pricing_promos: z.array(z.unknown()).default([]) });

function estimates(raw: unknown, tld: string): Price[] {
  const parsed = catalog.safeParse(raw);
  if (!parsed.success || parsed.data.tld !== tld) return [];
  const offers: Price[] = [];
  for (const item of parsed.data.pricing_standard) {
    const row = standard.safeParse(item);
    if (!row.success || row.data.register === undefined) continue;
    const { currency, period, register, renew, transfer } = row.data;
    offers.push({ currency, reportedAmount: register, renewalTermCost: renew, transferCost: transfer,
      registrationCost: period === 12 ? register : undefined, renewalCost: period === 12 ? renew : undefined,
      note: 'Standard rate for ' + period + ' months. Minimum term and tax inclusion unknown.' });
  }
  const now = Date.now();
  for (const item of parsed.data.pricing_promos) {
    const row = promotion.safeParse(item);
    if (!row.success || row.data.price === undefined) continue;
    const { currency, period, price, date_start, date_end, types } = row.data;
    if (now < Date.parse(date_start) || now >= Date.parse(date_end) || !types.includes('register')) continue;
    offers.push({ currency, reportedAmount: price, registrationCost: period === 12 ? price : undefined,
      promotion: 'Registration promotion through ' + date_end,
      note: 'Promotional rate for ' + period + ' months. Check account eligibility.' });
  }
  return offers;
}

export const providers: SearchProvider[] = [defineProvider({
  id: 'nextname', name: 'NextName', upstream: 'nextname', credentials: ['NEXTNAME_API_KEY'],
  optional: ['NEXTNAME_IDN_LANGUAGE'], quotes: true, batchSize: 3,
  rateLimits: [{ units: 'requests', limit: 60, windowMs: 60_000 }], requestsPerBatch: 1,
  notes: ['Wholesale account with allowlisted IP. Use NEXTNAME_IDN_LANGUAGE only for IDNs in the selected language.'],
  async check(domains) {
    const idn = domains.filter(name => /(^|\.)xn--/.test(name));
    const language = process.env.NEXTNAME_IDN_LANGUAGE?.trim();
    const skipped = language ? [] : idn;
    const domain_names = domains.filter(name => !skipped.includes(name));
    const rows = skipped.map(name => result(name, 'unsupported', 'registrar', 'IDN language required by NextName.'));
    if (!domain_names.length) return rows;
    const data = await json(base + 'domain-availability', {
      method: 'POST', headers: { ...headers(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ domain_names, idn_language: idn.length ? language : undefined }),
    });
    return rows.concat(envelope.parse(data).data.flatMap(checkResult));
  },
  async estimate(tld) {
    const data = await json(base + 'tlds/pricing?tld=' + encodeURIComponent(tld), { headers: headers() });
    return envelope.parse(data).data.flatMap(row => estimates(row, tld));
  },
})];
