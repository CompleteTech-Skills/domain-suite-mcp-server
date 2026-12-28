import { z } from 'zod';
import { normalizeDomain, splitDomain, tokenizeQuery } from '../../domain-utils.js';
import { json, reportPartial } from '../../http.js';
import { defineProvider, money, result, type CheckResult } from '../base.js';

const base = 'https://api.digmyname.com/functions/v1/public-api/';
const rowSchema = z.object({
  domain: z.string().min(3).max(254), available: z.boolean(), uncertain: z.boolean(),
  registry_reserved: z.boolean(), premium: z.boolean(), premium_unverified: z.boolean(),
  price_unverified: z.boolean(), price_usd: z.unknown().transform(money), for_sale: z.boolean(),
});
const supported = (tld: string) => /^[a-z]{2,24}(?:\.[a-z]{2,24})?$/.test(tld);
const seller = z.object({
  name: z.string().regex(/^[a-z\d. -]{1,64}$/i),
  reg_price_usd: z.unknown().transform(money), renew_price_usd: z.unknown().transform(money),
  transfer_price_usd: z.unknown().transform(money), promo_code: z.string().nullish(),
});

async function single(domain: string) {
  const data = await json(base + 'check?' + new URLSearchParams({ domain }));
  const row = rowSchema.parse(data?.result);
  if (normalizeDomain(row.domain) !== domain) throw new Error('Mismatched name');
  return row;
}

async function search(q: string, extensions: string[]) {
  const tlds = extensions.filter(supported).slice(0, 12);
  if (!q || !tlds.length) return [];
  if (extensions.length !== tlds.length) reportPartial('DigMyName supports up to 12 ASCII extensions');
  const params = new URLSearchParams({ q, tlds: tlds.join(',') });
  const data = await json(base + 'search?' + params);
  return z.array(z.unknown()).parse(data?.results).flatMap(item => {
    const parsed = rowSchema.safeParse(item);
    if (!parsed.success) return [];
    const row = parsed.data;
    try {
      const { sld, tld } = splitDomain(row.domain);
      return sld === q && tlds.includes(tld) ? [row] : [];
    } catch { return []; }
  });
}

function checkResult(row: z.infer<typeof rowSchema>): CheckResult {
  if (row.uncertain) return result(row.domain, 'unknown', 'indexed', 'DigMyName sources disagree');
  if (!row.available) return result(row.domain, row.registry_reserved ? 'reserved' : 'unavailable',
    'indexed', 'Combined RDAP, DNS and Fastly signals');
  // The registrar lookup can complete after the initial check. No standard
  // catalog price is safe to apply to a suspected or unpriced premium name.
  const price = row.price_usd;
  return result(row.domain, 'unknown', 'indexed', 'Positive search signal without registry confirmation',
    price !== undefined && !row.premium_unverified && !row.price_unverified ? {
      currency: 'USD', registrationCost: price, premium: row.premium, exact: false,
      note: 'DigMyName advertised price, verify with seller',
    } : undefined);
}

export const digmyname = defineProvider({
  id: 'digmyname', name: 'DigMyName', upstream: 'digmyname', credentials: [],
  batchSize: 12, estimates: true, requestsPerDomain: 1,
  rateLimits: [
    { units: 'requests', limit: 10, windowMs: 10_000 },
    { units: 'requests', limit: 60, windowMs: 60_000 },
    { units: 'domains', limit: 5000, windowMs: 86_400_000 },
  ],
  notes: ['https://digmyname.com — mixed DNS, RDAP and Fastly evidence. Resale requires an exact name.',
    'Up to twelve extensions per label. Prices reflect a weekly registrar comparison.'],
  async check(domains) {
    const groups = new Map<string, string[]>();
    for (const domain of domains) {
      const { sld, tld } = splitDomain(domain);
      const key = supported(tld) ? sld : domain;
      const group = groups.get(key) ?? [];
      group.push(tld);
      groups.set(key, group);
    }
    const rows: CheckResult[] = [];
    for (const [q, tlds] of groups) {
      try {
        if (tlds.length > 1) rows.push(...(await search(q, tlds)).map(checkResult));
        else rows.push(checkResult(await single(q.includes('.') ? q : q + '.' + tlds[0])));
      } catch (error) {
        if (!rows.length && groups.size === 1) throw error;
        reportPartial('DigMyName check failed for a label');
      }
    }
    return rows;
  },
  async suggest(query, tlds) {
    const label = tokenizeQuery(query).join('').slice(0, 63);
    return (await search(label, tlds)).filter(r => r.available && !r.uncertain).map(r => r.domain);
  },
  async estimate(tld) {
    if (!supported(tld)) return null;
    const data = await json(base + 'registrars?' + new URLSearchParams({ tld }));
    const prices = z.object({ tld: z.literal(tld), registrars: z.array(seller) }).parse(data);
    return prices.registrars.flatMap(row => row.reg_price_usd === undefined ? [] : [{
      currency: 'USD', seller: row.name, registrationCost: row.reg_price_usd,
      renewalCost: row.renew_price_usd, transferCost: row.transfer_price_usd,
      promotion: row.promo_code ? 'Coupon required' : undefined,
      note: 'Standard TLD catalog only. Premium names excluded.',
    }]);
  },
  async resale(query, tlds) {
    const domain = normalizeDomain(query);
    if (tlds.length && !tlds.includes(splitDomain(domain).tld)) return [];
    const row = await single(domain);
    return !row.uncertain && !row.available && row.for_sale
      ? [{ domain, kind: 'for sale signal' }] : [];
  },
});
