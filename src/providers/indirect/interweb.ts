import { z } from 'zod';
import { json } from '../../http.js';
import { fresh } from '../../evidence.js';
import { defineProvider, money, result } from '../base.js';
import { bearer, rows, seed } from './shared.js';

const endpoint = 'https://api.interweb.ao/v1/';
const basicPrice = z.object({
  register: z.number().nullish(), renew: z.number().nullish(), transfer: z.number().nullish(),
});
const whoisPrice = basicPrice.extend({
  currency: z.string(), quote_required: z.boolean().optional(), premium: z.boolean().optional(),
});

function headers() {
  const token = process.env.INTERWEB_API_KEY;
  return token ? { ...bearer(token), 'X-API-Mode': 'production' } : undefined;
}

export const interweb = defineProvider({
  id: 'interweb', name: 'Interweb Angola', upstream: 'interweb', batchSize: 10,
  credentials: [], optional: ['INTERWEB_API_KEY'], estimates: true, quotes: true, suggestCost: true,
  rateLimits: [
    { units: 'domains', limit: 60, windowMs: 3_600_000 },
    { units: 'requests', limit: 30, windowMs: 60_000 },
  ],
  notes: [
    'Batch WHOIS returns indicative prices. For account prices on single names, use a production domains:read key.',
    'Only enable catalog:read for optional catalog estimates. Anonymous WHOIS is limited to 60 names/hour.',
  ],
  async check(domains) {
    if (domains.length === 1 && process.env.INTERWEB_API_KEY) {
      const payload = await json(endpoint + 'domains/availability?domain=' + domains[0], { headers: headers() });
      const data = z.object({
        domain: z.string(), available: z.boolean().nullable(), status: z.string(), portal_only: z.boolean().optional(),
        one_year_price: basicPrice.nullish(), currency: z.string().optional(),
        prices: z.array(z.object({ years: z.number().int().min(1).max(10), register: z.number().nullable() })).optional(),
      }).parse(payload?.data);
      const terms = data.prices?.filter(term => money(term.register) !== undefined).sort((a, b) => a.years - b.years);
      const lowest = terms?.[0];
      const first = money(data.one_year_price?.register);
      const quote = data.currency && (lowest || first !== undefined) ? {
        currency: data.currency, registrationCost: first, minimumRegistrationYears: lowest?.years ?? 1,
        totalInitialCost: money(lowest?.register) ?? first, renewalCost: money(data.one_year_price?.renew),
        transferCost: money(data.one_year_price?.transfer),
      } : undefined;
      if (data.portal_only) return [result(data.domain, 'restricted', 'registrar', 'Only available in the portal.')];
      if (data.status === 'available' && data.available === true)
        return [result(data.domain, 'unknown', 'registrar', 'Account reports available. Registry provenance unspecified.', quote)];
      return [result(data.domain, data.available === false ? 'unavailable' : 'unknown', 'registrar',
        'No affirmative account result.')];
    }
    const response = await json(endpoint + 'whois?' + new URLSearchParams({ domains: domains.join(',') }),
      { headers: headers() });
    return rows(response?.data).map(row => {
      if (row.status === 'error') {
        const unsupported = z.object({ details: z.object({ reason: z.literal('extension_not_supported') }) })
          .safeParse(row.error).success;
        return result(row.domain, unsupported ? 'unsupported' : 'failed', 'whois', 'Interweb lookup error.');
      }
      const parsed = whoisPrice.safeParse(row.price);
      const price = parsed.success && !parsed.data.quote_required ? parsed.data : undefined;
      const quote = price && money(price.register) !== undefined ? {
        exact: false, currency: price.currency, registrationCost: money(price.register),
        renewalCost: money(price.renew), transferCost: money(price.transfer), premium: price.premium,
        note: 'Indicative one-year WHOIS price. Account pricing may differ.',
      } : undefined;
      if (row.status === 'not_allowed') return result(row.domain, 'restricted', 'whois', 'Name not allowed.');
      const stamp = z.string().datetime({ offset: true }).safeParse(row.checked_at);
      const registered = row.status === 'registered' && row.available === false && stamp.success && fresh(stamp.data);
      const check = registered ? result(row.domain, 'registered', 'whois', 'Interweb WHOIS registration found.', quote)
        : result(row.domain, 'unknown', 'whois', row.status === 'available'
          ? 'WHOIS reports free. Confirm with the registry.' : 'No recent confirmation.', quote);
      return { ...check, checkedAt: stamp.success ? new Date(stamp.data).toISOString() : undefined };
    });
  },
  async suggest(query, tlds) {
    const data = await json(endpoint + 'whois/' + seed(query) + '.' + tlds[0], { headers: headers() });
    return rows(data?.data?.alternatives ?? []).slice(0, 4).map(row => row.domain);
  },
  async estimate(tld) {
    if (!process.env.INTERWEB_API_KEY) return null;
    const data = await json(endpoint + 'catalog/tlds?extension=' + tld, { headers: headers() });
    const records = z.array(z.object({
      extension: z.string(), currency: z.string(), register: z.record(z.number().nullable()),
      renew: z.record(z.number().nullable()), transfer: z.record(z.number().nullable()),
    })).parse(data?.data);
    const row = records.find(item => item.extension === '.' + tld);
    if (!row) return null;
    const years = Object.keys(row.register).filter(k => money(row.register[k]) !== undefined && /^([1-9]|10)$/.test(k))
      .map(Number).sort((a, b) => a - b)[0];
    if (!years) return null;
    return {
      currency: row.currency, registrationCost: money(row.register[1]), renewalCost: money(row.renew[1]),
      transferCost: money(row.transfer[1]), minimumRegistrationYears: years, totalInitialCost: money(row.register[years]),
    };
  },
});
