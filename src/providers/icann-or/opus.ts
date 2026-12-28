import { z } from 'zod';
import { normalizeDomain } from '../../domain-utils.js';
import { json, reportPartial } from '../../http.js';
import { defineProvider, money, result, type CheckResult } from '../base.js';

// OpusDNS's generated OpenAPI contract is linked from docs/providers/icann-or.json.
const premiumRate = z.object({
  action: z.string(), currency: z.string(), price: z.string(),
});
const checked = z.object({
  domain: z.string(), domain_ace: z.string(), available: z.boolean(), is_premium: z.boolean().optional(),
  reason: z.string().nullable(), claims_key: z.string().nullish(),
  error: z.object({ type: z.string(), code: z.string().nullish() }).nullish(),
  premium_pricing: z.object({ prices: z.array(premiumRate) }).nullish(),
});
const price = z.object({
  currency: z.string(), amount: z.string().nullable(),
  period: z.object({ value: z.number().int().positive(), unit: z.enum(['y', 'm', 'd']) }),
});
const suggestion = z.object({
  domain: z.string(), available: z.boolean(), premium: z.boolean(), price, renewal_price: price.nullish(),
  marketplace: z.object({ name: z.literal('fruits') }).nullish(),
  connected_account: z.unknown(), error: z.unknown(),
});

async function get(path: string, params: URLSearchParams) {
  const data = await json('https://api.opusdns.com/v1/' + path + '?' + params,
    { headers: { 'X-Api-Key': process.env.OPUSDNS_API_KEY! } });
  return z.array(z.unknown()).parse(data?.results);
}

async function search(query: string, tlds: string[], limit: number, resale = false) {
  const params = new URLSearchParams({ query, limit: String(Math.min(limit, 100)) });
  for (const tld of tlds) params.append('tlds', tld);
  if (resale) params.set('marketplaces', 'fruits');
  return (await get('domain-search/suggest', params)).flatMap(row => {
    const item = suggestion.safeParse(row);
    return item.success && !item.data.error ? [item.data] : [];
  });
}

function parse(row: z.infer<typeof checked>): CheckResult {
  const domain = normalizeDomain(row.domain_ace);
  if (normalizeDomain(row.domain) !== domain) return result(domain, 'failed', 'registry', 'Domain fields disagree');
  if (row.error) {
    return row.error.type === 'validation_error'
      ? result(domain, 'unsupported', 'registrar', 'Name or TLD unsupported by OpusDNS')
      : result(domain, 'failed', 'registry', 'Registry query failed');
  }
  if (row.claims_key) return result(domain, 'restricted', 'registry', 'Trademark acknowledgement required');
  if (!row.available) {
    if (row.reason === 'Reserved') return result(domain, 'reserved', 'registry', 'Registry reservation');
    if (row.reason === 'Domain exists') return result(domain, 'registered', 'registry', 'Registry reports existing domain');
    return result(domain, 'unavailable', 'registry', 'Not available to register');
  }
  if (row.reason) return result(domain, 'failed', 'registry', 'Contradictory registry result');
  const prices = row.premium_pricing?.prices;
  const registration = prices?.find(rate => rate.action === 'create');
  const amount = (action: string) => money(prices?.find(rate =>
    rate.action === action && rate.currency === registration?.currency)?.price);
  return result(domain, row.is_premium ? 'premium' : 'available', 'registry', 'Real-time registry check',
    registration && row.is_premium ? {
      currency: registration.currency, premium: true, reportedAmount: money(registration.price),
      renewalTermCost: amount('renew'), transferCost: amount('transfer'),
      note: 'Registry premium action prices. Billing period not specified.',
    } : undefined);
}

export const opus = defineProvider({
  id: 'opusdns', name: 'OpusDNS', upstream: 'opusdns', credentials: ['OPUSDNS_API_KEY'],
  batchSize: 25, quotes: true, requestsPerBatch: 2,
  notes: ['Registry checks use repeated domains parameters. Fruits resale is for EUR-billed organizations only.'],
  async check(domains) {
    const params = new URLSearchParams();
    for (const domain of domains) params.append('domains', domain);
    const rows = await get('domains/check', params);
    const results = rows.flatMap(item => {
      const checkedRow = checked.safeParse(item);
      if (!checkedRow.success) return [];
      try { return [parse(checkedRow.data)]; } catch { return []; }
    });
    // The full-name (first) result is authoritative, unlike generated suggestions.
    // Accounts on their own accreditation receive only the OpusDNS service fee.
    const exact = results[0];
    if (domains.length === 1 && results.length === 1 && exact.domain === domains[0] && exact.status === 'available') {
      const item = await get('domain-search/suggest', new URLSearchParams({ query: exact.domain, limit: '1' }))
        .then(rows => {
          const row = suggestion.parse(rows[0]);
          if (row.error || row.marketplace || normalizeDomain(row.domain) !== exact.domain) {
            throw new Error('No exact price result');
          }
          return row;
        }).catch(() => {
          reportPartial('OpusDNS supplemental price unavailable');
          return undefined;
        });
      if (item && (!item.available || item.premium)) {
        return [result(exact.domain, 'unknown', 'registry', 'Conflicting registry check and full-name price check')];
      }
      if (item && !item.connected_account && item.price.period.unit === 'y') {
        const { amount, currency, period } = item.price;
        const renewal = item.renewal_price;
        if (money(amount) !== undefined) {
          exact.quote = {
            currency, premium: false, reportedAmount: money(amount),
            registrationCost: period.value === 1 ? money(amount) : undefined,
            renewalCost: renewal && renewal.period.unit === 'y' && renewal.period.value === 1 &&
              renewal.currency === currency ? money(renewal.amount) : undefined,
            note: 'Organization price for ' + period.value + ' year(s). Minimum term unspecified.',
          };
        }
      }
    }
    return results;
  },
  async suggest(query, tlds, limit) {
    return (await search(query, tlds, limit)).filter(item => !item.marketplace).map(item => item.domain);
  },
  async resale(query, tlds, limit) {
    return (await search(query, tlds, limit, true)).flatMap(item => item.marketplace && !item.available ? [{
      domain: item.domain, upstream: item.marketplace.name, price: money(item.price.amount), currency: item.price.currency,
      kind: 'marketplace price excluding transfer',
    }] : []);
  },
});
