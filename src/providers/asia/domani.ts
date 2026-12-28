import { z } from 'zod';
import { normalizeDomain, splitDomain } from '../../domain-utils.js';
import { json, ProviderError, reportPartial } from '../../http.js';
import { defineProvider, money, result } from '../base.js';

function get(path: 'domains/search' | 'domains/suggest' | 'tlds', params: Record<string, string>) {
  const token = process.env.DOMANI_API_KEY;
  const headers = new Headers({ Accept: 'application/json' });
  if (token) headers.set('Authorization', `Bearer ${token}`);
  return json(`https://domani.run/api/${path}?${new URLSearchParams(params)}`, { headers });
}

const searchRow = z.object({
  domain: z.string(), available: z.boolean(), price: z.number().nonnegative(), currency: z.literal('USD'),
  error: z.boolean().optional(), tld_kind: z.string().optional(), registry_status: z.string().optional(),
  registry_price: z.unknown(), renewal_price: z.unknown(), min_term_price: z.unknown(),
  min_years: z.number().int().positive().optional(),
  for_sale: z.object({ price: z.number().nonnegative(), currency: z.literal('USD'), source: z.string() }).optional(),
});

// AI quotas apply independently of search, and are much smaller for anonymous callers.
let prompts: number[] = [];
function reservePrompt() {
  const now = Date.now();
  prompts = prompts.filter(time => now - time < 86_400_000);
  if (prompts.length >= (process.env.DOMANI_API_KEY ? 50 : 3) ||
      prompts.filter(time => now - time < 60_000).length >= 10) {
    throw new ProviderError('Domani suggestion quota reached');
  }
  prompts.push(now);
}

export const domani = defineProvider({
  id: 'domani', name: 'Domani', upstream: 'Domani registrars and registry RDAP',
  credentials: [], optional: ['DOMANI_API_KEY'], batchSize: 20, quotes: true,
  rateLimits: [{ units: 'requests', limit: 20, windowMs: 60_000 }],
  notes: ['AI suggestions share a daily quota. Resale searches exact names or one label across requested extensions.'],
  async check(domains) {
    const data = await get('domains/search', { domains: domains.join(','), source: 'primary' });
    return z.array(z.unknown()).parse(data?.results).flatMap(value => {
      const parsed = searchRow.safeParse(value);
      if (!parsed.success) return [];
      const item = parsed.data;
      const domain = item.domain;
      if (item.error) return [result(domain, 'failed', 'rdap', 'Registration check failed')];
      if (item.tld_kind === 'alt_root' || item.price === 0) {
        return [result(domain, 'unsupported', 'registrar', 'Extension unavailable at Domani')];
      }
      if (item.registry_status === 'reserved') return [result(domain, 'reserved', 'registry', 'Reserved by registry')];
      if (item.registry_status === 'premium') {
        const price = money(item.registry_price);
        return [result(domain, 'restricted', 'registry', 'Registry premium cannot be purchased via Domani',
          price === undefined ? undefined : { currency: 'USD', registrationCost: price, premium: true })];
      }
      if (item.registry_status || item.for_sale) return [result(domain, 'unknown', 'registrar', 'Unresolved status')];
      if (!item.available) return [result(domain, 'unavailable', 'rdap', 'Unavailable in primary search')];
      return [result(domain, 'available', 'registry', 'Registrar checked after RDAP', {
        currency: item.currency, registrationCost: item.price, renewalCost: money(item.renewal_price),
        minimumRegistrationYears: item.min_years ?? 1, totalInitialCost: money(item.min_term_price),
      })];
    });
  },
  async estimate(tld) {
    const data = await get('tlds', { search: tld, kind: 'tld,second_level' });
    const row = z.array(z.object({
      tld: z.string(), registration: z.unknown(), renewal: z.unknown(), transfer: z.unknown(),
    })).parse(data?.tlds).find(item => item.tld === tld);
    if (!row || money(row.registration) === undefined) return null;
    return {
      currency: 'USD', registrationCost: money(row.registration), renewalCost: money(row.renewal),
      transferCost: money(row.transfer),
    };
  },
  async suggest(query, tlds, limit) {
    if (query.length > 500 || query.length < 3 || tlds.length > 20) throw new ProviderError('Domani prompt limits exceeded');
    reservePrompt();
    const data = await get('domains/suggest', { prompt: query, count: String(Math.min(limit, 20)), tlds: tlds.join(',') });
    return z.array(z.object({ domain: z.string() })).parse(data?.suggestions).map(item => item.domain);
  },
  async resale(query, tlds, limit) {
    const names = query.includes('.') ? [normalizeDomain(query)] :
      tlds.slice(0, 20).map(tld => normalizeDomain(`${query}.${tld}`));
    const wanted = new Set(names.filter(name => !tlds.length || tlds.includes(splitDomain(name).tld)));
    if (!tlds.length && !query.includes('.')) reportPartial('Domani needs a full name or target extensions');
    if (!wanted.size) return [];
    if (tlds.length > 20 && !query.includes('.')) reportPartial('Domani checks the first 20 extensions');
    const data = await get('domains/search', { domains: [...wanted].join(','), source: 'all' });
    return z.array(searchRow).parse(data?.results).flatMap(row => {
      const item = row.for_sale;
      if (row.error || row.tld_kind === 'alt_root' || !item || !wanted.has(normalizeDomain(row.domain))) return [];
      const source = item.source.toLowerCase();
      const upstream = ['sedo', 'afternic', 'domani'].includes(source) ? source : 'other aftermarket';
      return [{ domain: row.domain, upstream, price: item.price, currency: item.currency, kind: 'listing' }];
    }).slice(0, limit);
  },
});
