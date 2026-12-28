import { z } from 'zod';
import { TtlCache } from '../../cache.js';
import { normalizeDomain, splitDomain } from '../../domain-utils.js';
import { json, ProviderError, readText, request } from '../../http.js';
import { defineProvider, money, result } from '../base.js';

// Both APIs take a single label. Never send an arbitrary free-text description.
function seed(query: string) {
  return splitDomain(query.replace(/\s+/g, '') + '.com').sld;
}

async function zeroLink(path: 'search' | 'quote', body: object) {
  return json('https://api.0.link/api/domains/' + path, {
    method: 'POST', headers: {
      Authorization: 'Bearer ' + process.env.ZERO_LINK_API_KEY!, 'Content-Type': 'application/json',
    }, body: JSON.stringify(body),
  });
}

export const zero = defineProvider({
  id: 'zero-link', name: '0.link', upstream: 'zero-link', credentials: ['ZERO_LINK_API_KEY'],
  batchSize: 10, requestsPerBatch: 1, quotes: true, rateLimits: [{ units: 'requests', limit: 60, windowMs: 60_000 }],
  async suggest(query, tlds) {
    const data = await zeroLink('search', { query: seed(query), tlds });
    if (!Array.isArray(data?.results)) throw new Error('Missing domain search results');
    return data.results.filter((row: any) => row?.available === true).map((row: any) => row.name);
  },
  async check(domains) {
    const data = await zeroLink('quote', { domains: domains.map(name => ({ name, years: 1 })) });
    const row = z.object({
      name: z.string(), years: z.literal(1), available: z.boolean(),
      price: z.object({ registration: z.unknown(), total: z.unknown(), currency: z.string() }).nullish(),
    });
    return z.array(z.unknown()).parse(data?.quotes).flatMap(raw => {
      const parsed = row.safeParse(raw);
      if (!parsed.success) return [];
      const { name, available, price } = parsed.data;
      return [result(name, available ? 'available' : 'unavailable', 'registrar',
        '0.link quote for one year. Registry freshness unspecified.', available && price ? {
          currency: price.currency, registrationCost: money(price.registration),
          totalInitialCost: money(price.total), minimumRegistrationYears: 1,
        } : undefined)];
    });
  },
});

const certBase = 'https://dns-api.certping.com/api/v1/domains/token-api/domains/';
const headers = () => ({ Authorization: 'Bearer ' + process.env.CERTPING_API_KEY! });
const term = z.object({ years: z.number().int().positive(), total: z.number().nonnegative().finite() });
const rate = z.object({
  tld: z.string(), registrationPrice: z.unknown(), renewalPrice: z.unknown(), transferPrice: z.unknown(),
});
const check = rate.extend({
  domain: z.string(), availability: z.enum(['AVAILABLE', 'TAKEN', 'UNKNOWN']),
  purchasable: z.boolean(), premium: z.boolean(), registrationTerms: z.array(term).nullish(),
});
const catalog = z.object({
  currency: z.string(), prices: z.array(rate.extend({ registrationTerm: term.nullish(), renewalTerm: term.nullish() })),
});
const prices = new TtlCache<z.infer<typeof catalog>>(180_000);
let blockedUntil = 0;

async function availability(input: { name: string } | { domain: string }) {
  const wait = Math.ceil((blockedUntil - Date.now()) / 1000);
  if (wait > 0) throw new ProviderError('Registry busy', 503, wait, true);
  const response = await request(certBase + 'availability?' + new URLSearchParams(input), { headers: headers() }, [400]);
  if (response.status === 400) {
    await response.body?.cancel();
    return null;
  }
  const data = z.object({
    query: z.string(), currency: z.string(), results: z.array(z.unknown()),
    retryAfterSeconds: z.number().int().positive().nullish(),
  }).parse(JSON.parse(await readText(response)));
  if (data.retryAfterSeconds) blockedUntil = Date.now() + data.retryAfterSeconds * 1000;
  return data;
}

export const certping = defineProvider({
  id: 'certping', name: 'CertPing', upstream: 'certping', credentials: ['CERTPING_API_KEY'],
  batchSize: 1, quotes: true, rateLimits: [{ units: 'requests', limit: 60, windowMs: 60_000 }],
  notes: ['Domain search and prices scope. Results can be cached for one minute.'],
  async suggest(query) {
    const reply = await availability({ name: seed(query) });
    return (reply?.results ?? []).flatMap(raw => {
      const row = check.safeParse(raw);
      return row.success && row.data.availability === 'AVAILABLE' ? [row.data.domain] : [];
    });
  },
  async check([domain]) {
    const response = await availability({ domain });
    if (!response) return [result(domain, 'unsupported', 'registrar', 'Rejected name or unsupported ending.')];
    if (normalizeDomain(response.query) !== domain) throw new Error('Mismatched CertPing response');
    return response.results.flatMap(raw => {
      const parsed = check.safeParse(raw);
      if (!parsed.success) return [];
      const row = parsed.data;
      const minimum = row.registrationTerms?.sort((a, b) => a.years - b.years)[0];
      const status = row.availability === 'TAKEN' ? 'unavailable' : row.availability === 'UNKNOWN' ? 'unknown' :
        !row.purchasable ? 'restricted' : row.premium ? 'premium' : 'available';
      // A registry answer may already be one minute old, with no timestamp.
      return [result(row.domain, status, 'registrar', 'CertPing status may be cached for one minute.',
        row.availability === 'AVAILABLE' ? {
          currency: response.currency, registrationCost: money(row.registrationPrice), premium: row.premium,
          renewalCost: money(row.renewalPrice), transferCost: money(row.transferPrice),
          minimumRegistrationYears: minimum?.years, totalInitialCost: minimum?.total,
        } : undefined)];
    });
  },
  async estimate(tld) {
    const response = await prices.getOrLoad('prices', async () =>
      catalog.parse(await json(certBase + 'prices', { headers: headers() })));
    const row = response.prices.find(p => p.tld === tld);
    return row ? {
      currency: response.currency, registrationCost: money(row.registrationPrice),
      renewalCost: money(row.renewalPrice), transferCost: money(row.transferPrice),
      minimumRegistrationYears: row.registrationTerm?.years,
      totalInitialCost: row.registrationTerm?.total, renewalTermCost: row.renewalTerm?.total,
    } : null;
  },
});
