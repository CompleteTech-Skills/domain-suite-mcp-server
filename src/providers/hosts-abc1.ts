import { z } from 'zod';
import { normalizeDomain, splitDomain } from '../domain-utils.js';
import { json } from '../http.js';
import { defineProvider, result, type SearchProvider } from './base.js';

// Each reseller account belongs to one country site. There is no redirect,
// credential fallback or endpoint selection from the search argument.
const sites = [
  ['afriregister', 'International', 'afriregister.africa', 'AFRIREGISTER_API_KEY'],
  ['afriregister-bf', 'Burkina Faso', 'afriregister.bf', 'AFRIREGISTER_BF_API_KEY'],
  ['afriregister-tz', 'Tanzania', 'afriregister.co.tz', 'AFRIREGISTER_TZ_API_KEY'],
  ['afriregister-ug', 'Uganda', 'afriregister.co.ug', 'AFRIREGISTER_UG_API_KEY'],
] as const;

// The public quick start does not specify amounts, currency or period fields
// inside reseller_pricing. Never infer a quote from storefront currency.
const check = z.object({
  success: z.literal(true),
  error: z.never().optional(),
  data: z.object({
    available: z.boolean().nullish(),
    premium: z.boolean().nullish(),
    manual: z.boolean().optional(),
    pending: z.boolean().optional(),
    domain_name: z.string().optional(),
    tld: z.string().optional(),
  }),
});

export const providers: SearchProvider[] = sites.map(([id, country, host, key]) => defineProvider({
  id, name: 'Afriregister ' + country, upstream: 'afriregister',
  credentials: [key], batchSize: 1, explicitOnly: true, bulk: false, metered: true,
  maxRequests: 1, concurrency: 1,
  notes: ['Approved reseller account only. Confirm your account quota and tariff before enabling.',
    'The registrar can handle extensions manually. No public price schema or registry freshness guarantee.'],
  async check([domain]) {
    const { sld, tld } = splitDomain(domain);
    const reply = await json('https://' + host + '/api/domains/check/', {
      method: 'POST',
      headers: { 'X-API-Key': process.env[key]!, 'Content-Type': 'application/json' },
      body: JSON.stringify({ domain_name: sld, tld }),
    });
    const { data } = check.parse(reply);
    if (normalizeDomain((data.domain_name ?? sld) + '.' + (data.tld ?? tld)) !== domain) {
      return [result(domain, 'failed', 'registrar', 'Mismatched reseller result')];
    }
    if (data.manual || data.pending) {
      return [result(domain, 'unknown', 'registrar', 'Manual or pending processing at Afriregister')];
    }
    if (typeof data.available !== 'boolean') return [result(domain, 'failed', 'registrar', 'Missing availability')];
    if (!data.available) return [result(domain, 'unavailable', 'registrar', 'Unavailable at Afriregister')];
    return [result(domain, data.premium ? 'premium' : 'available', 'registrar',
      'Afriregister reports availability. Registry confirmation required.')];
  },
}));
