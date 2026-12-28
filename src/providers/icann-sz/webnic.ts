import { z } from 'zod';
import { normalizeDomain, splitDomain } from '../../domain-utils.js';
import { json, reportPartial } from '../../http.js';
import type { Price } from '../../types.js';
import { defineProvider, money, result } from '../base.js';

async function read(path: string, body?: object) {
  const data = await json('https://api.webnic.cc/' + path, {
    headers: { Authorization: 'Bearer ' + process.env.WEBNIC_TOKEN, 'Content-Type': 'application/json' },
    ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
  });
  if (data?.code !== '1000' || !data.data) throw new Error('WebNIC request failed');
  return data.data;
}

const suggestion = z.object({
  domainName: z.string(), isMarketplaceDomain: z.boolean(), price: z.number().nonnegative().optional(),
});
async function suggestions(query: string) {
  const data = await read('sdm/v2/suggestion-domains?' + new URLSearchParams({ domainName: query }));
  return z.array(suggestion).parse(data);
}

const rates = z.record(z.object({ ascii: z.record(z.unknown()), idn: z.record(z.unknown()).optional() }));
function estimates(value: unknown, currency: string): Price[] {
  const table = rates.safeParse(value);
  if (!table.success || !table.data.register) return [];
  const { register, renewal, transfer } = table.data;
  const prices: Price[] = [];
  for (const type of ['ascii', 'idn'] as const) {
    const annual = money(register[type]?.['1']);
    if (annual !== undefined) prices.push({
      currency, registrationCost: annual,
      renewalCost: money(renewal?.[type]?.['1']), transferCost: money(transfer?.[type]?.['1']),
      note: type === 'idn' ? 'WebNIC IDN catalog rate' : 'WebNIC ASCII catalog rate',
    });
  }
  return prices;
}

export const webnic = defineProvider({
  id: 'webnic', name: 'WebNIC', upstream: 'webnic', credentials: ['WEBNIC_TOKEN'], batchSize: 1, quotes: true,
  rateLimits: [{ units: 'requests', windowMs: 86_400_000, limit: 5000 },
    { units: 'requests', windowMs: 31 * 86_400_000, limit: 100_000 }],
  notes: ['Partner JWT and allowlisted IP. Catalog base currency and marketplace currency can be unspecified.'],
  async check([domain]) {
    const data = await read('domain/v2/query?' + new URLSearchParams({ domainName: domain }));
    const row = z.object({
      available: z.boolean(), premium: z.boolean(), online: z.boolean(), landrush: z.boolean().optional(),
      punyCodeDomainName: z.string(), premiumInfo: z.object({
        currency: z.string(), registerPrice: z.unknown(), renewPrice: z.unknown(), transferPrice: z.unknown(),
      }).optional(),
    }).parse(data);
    const name = row.punyCodeDomainName;
    if (!row.online || row.landrush) return [result(name, 'restricted', 'registrar', 'Preorder or landrush only')];
    if (!row.available) return [result(name, 'unavailable', 'registrar', 'WebNIC reports unavailable')];
    const price = row.premium && row.premiumInfo;
    return [result(name, row.premium ? 'premium' : 'available', 'registrar',
      'WebNIC online check. Registry freshness unspecified.', price ? {
        premium: true, currency: price.currency, reportedAmount: money(price.registerPrice),
        renewalCost: money(price.renewPrice), transferCost: money(price.transferPrice),
        note: 'The registration amount does not specify a term.',
      } : undefined)];
  },
  async estimate(tld) {
    const data = await read('domain/v2/exts/pricing', {
      filters: [{ field: 'productKey', value: tld }], pagination: { page: 1, pageSize: 10 },
    });
    const row = z.array(z.object({
      productKey: z.string(), productPricing: z.object({ price: z.unknown(), localPrice: z.record(z.unknown()).optional() }),
    })).parse(data.items).find(row => row.productKey.toLowerCase() === tld);
    if (!row) return null;
    const { price, localPrice } = row.productPricing;
    const offers = estimates(price, 'UNKNOWN');
    for (const [currency, value] of Object.entries(localPrice ?? {})) {
      if (/^[a-z]{3}$/i.test(currency)) offers.push(...estimates(value, currency.toUpperCase()));
    }
    return offers;
  },
  async suggest(query, tlds, limit) {
    const label = query.trim().toLowerCase().replace(/\s+/g, '');
    async function byTld() {
      // A free-form brief can still work with keyword suggestions when it
      // cannot safely form the domain seed required by the other operation.
      const seed = normalizeDomain(label.includes('.') ? label : label + '.' + tlds[0]);
      const params = new URLSearchParams({ domainName: seed, sortBy: tlds.join(',') });
      const data = await read('domain/v2/smart-query?' + params);
      return z.array(z.object({
        available: z.boolean(), punyCodeDomainName: z.string(),
      })).parse(data.resultList).filter(item => item.available).map(item => item.punyCodeDomainName);
    }
    const outcomes = await Promise.allSettled([
      byTld(),
      suggestions(query).then(items => items.filter(item => !item.isMarketplaceDomain).map(item => item.domainName)),
    ]);
    const found = outcomes.filter(item => item.status === 'fulfilled').flatMap(item => item.value);
    if (outcomes.every(item => item.status === 'rejected')) throw new Error('WebNIC suggestions failed');
    if (outcomes.some(item => item.status === 'rejected')) reportPartial('One WebNIC suggestion source failed');
    return [...new Set(found)].flatMap(name => {
      try { return tlds.includes(splitDomain(name).tld) ? [normalizeDomain(name)] : []; } catch { return []; }
    }).slice(0, limit);
  },
  async resale(query, tlds, limit) {
    return (await suggestions(query)).filter(item => item.isMarketplaceDomain).flatMap(item => {
      let domain;
      try { domain = normalizeDomain(item.domainName); } catch { return []; }
      if (tlds.length && !tlds.includes(splitDomain(domain).tld)) return [];
      return [{ domain, kind: item.price ? 'fixed-price' : 'make-offer', price: item.price || undefined, currency: 'UNKNOWN' }];
    }).slice(0, limit);
  },
});
