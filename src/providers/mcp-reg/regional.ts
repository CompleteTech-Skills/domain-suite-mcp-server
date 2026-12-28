import { z } from 'zod';
import { splitDomain } from '../../domain-utils.js';
import { json, ProviderError, reportPartial, text } from '../../http.js';
import { TtlCache } from '../../cache.js';
import { defineProvider, money, result } from '../base.js';
import { available, candidate, currency, decimal, names, post, sameName, unsupported } from './common.js';

const arabyApi = 'https://panel.arabyhost.com/api/partner/v1';
const accountPrice = z.object({
  register: decimal.nullish(), renew: decimal.nullish(), transfer: decimal.nullish(),
});
const arabyReseller = defineProvider({
  id: 'arabyhost-reseller', name: 'ArabyHost reseller', upstream: 'arabyhost',
  credentials: ['ARABYHOST_RESELLER_KEY'], batchSize: 50, quotes: true,
  rateLimits: [{ units: 'requests', limit: 120, windowMs: 60_000 },
    { units: 'domains', limit: 60, windowMs: 60_000 }],
  notes: ['Reseller account pricing. The public sample key must not be used for real checks.'],
  async check(domains) {
    const { data } = z.object({ data: z.array(candidate.extend({
      available: z.boolean().nullable(), premium: z.boolean().optional(), min_years: z.number().optional(),
      reason: z.string().nullish(), price: accountPrice.extend({ currency }).nullish(),
    })) }).parse(await json(arabyApi + '/domains/check', post({ domains }, process.env.ARABYHOST_RESELLER_KEY)));
    return data.map(r => {
      if (r.reason === 'tld_unsupported') return unsupported(r.domain);
      if (r.reason === 'try_again') return result(r.domain, 'failed', 'registrar', 'Reseller check incomplete');
      if (r.reason === 'premium') return result(r.domain, 'restricted', 'registrar', 'Premium name not offered');
      const status = r.available === null ? 'unknown' : r.available ? r.premium ? 'premium' : 'available' : 'unavailable';
      return result(r.domain, status, 'registrar', 'Reseller check, registry freshness unspecified',
        r.available && r.price ? {
          currency: r.price.currency, registrationCost: money(r.price.register), renewalCost: money(r.price.renew),
          transferCost: money(r.price.transfer), minimumRegistrationYears: r.min_years, premium: r.premium,
        } : undefined);
    });
  },
  async estimate(tld) {
    const raw = await json(arabyApi + '/prices?tld=' + encodeURIComponent(tld),
      { headers: { Authorization: 'Bearer ' + process.env.ARABYHOST_RESELLER_KEY } });
    const { data } = z.object({ data: z.object({ currency, per: z.literal('year'),
      tlds: z.array(accountPrice.extend({ tld: z.string(), min_years: z.number().optional() })) }) }).parse(raw);
    const row = data.tlds.find(e => e.tld === tld);
    return row ? { currency: data.currency, registrationCost: money(row.register), renewalCost: money(row.renew),
      transferCost: money(row.transfer), minimumRegistrationYears: row.min_years } : null;
  },
});

const betadomain = defineProvider({
  id: 'betadomain', name: 'betadomain.de', upstream: 'betadomain', credentials: [], batchSize: 1, quotes: true,
  rateLimits: [{ units: 'requests', limit: 30, windowMs: 60_000 },
    { units: 'requests', limit: 300, windowMs: 21_600_000 }],
  async check([domain]) {
    const r = candidate.extend({ supported: z.boolean().optional(), available: z.boolean().nullish(),
      registerEur: decimal.nullish(), renewEur: decimal.nullish(), transferEur: decimal.nullish() })
      .parse(await json('https://betadomain.de/api/domain/check', post({ domain })));
    if (r.supported === false) return [unsupported(r.domain)];
    if (r.available === undefined) throw new ProviderError('Missing availability field');
    return [result(r.domain, r.available === null ? 'unknown' : r.available ? 'available' : 'unavailable',
      'registry', 'betadomain registry check, EUR annual prices include VAT',
      r.available && r.registerEur != null ? { currency: 'EUR', registrationCost: money(r.registerEur),
        renewalCost: money(r.renewEur), transferCost: money(r.transferEur) } : undefined)];
  },
  async suggest(query, tlds, limit) {
    const label = query.replace(/\s+/g, '').toLowerCase();
    if (!/^[a-zäöüß0-9-]{1,63}$/.test(label)) return [];
    const data = await json('https://betadomain.de/api/domain/search', post({ query: label }));
    return names(z.object({ results: z.array(candidate) }).parse(data).results, tlds, limit);
  },
});

const launchedTlds = ['ph', 'com.ph', 'net.ph', 'org.ph'];
const peso = z.object({ currency: z.literal('PHP'), amount: decimal });
async function launchedSearch(q: string) {
  const data = await json('https://launched.ph/api/v1/availability?' + new URLSearchParams({ q }));
  return z.object({ status: z.enum(['ok', 'unavailable']),
    names: z.array(available.extend({ blocked: z.boolean() })),
    price: z.object({ firstYear: peso, renewalPerYear: peso, vatIncluded: z.literal(true) }) }).parse(data);
}
const launched = defineProvider({
  id: 'launched-ph', name: 'Launched Philippines', upstream: 'launched-ph',
  credentials: [], batchSize: 1, quotes: true,
  async check([domain]) {
    if (!launchedTlds.includes(splitDomain(domain).tld)) return [unsupported(domain)];
    const data = await launchedSearch(domain);
    if (data.status === 'unavailable') return [result(domain, 'unknown', 'registrar', 'Checkout capacity paused')];
    return data.names.map(row => result(row.domain,
      row.blocked ? 'restricted' : row.available ? 'available' : 'unavailable',
      'registry', 'Launched registry lookup, PHP including VAT', row.available && !row.blocked ?
        { currency: 'PHP', registrationCost: money(data.price.firstYear.amount),
          renewalCost: money(data.price.renewalPerYear.amount) } : undefined));
  },
  async suggest(query, tlds, limit) {
    if (!tlds.some(t => launchedTlds.includes(t)) || query.length > 200) return [];
    return names((await launchedSearch(query)).names, tlds, limit);
  },
});

const monaApi = 'https://api.monacloud.vn/api/domains/search?';
const monaRows = z.array(available.extend({ price_vnd: decimal.nullish() }));
const mona = defineProvider({
  id: 'monadomain', name: 'MONA Domain', upstream: 'monadomain',
  credentials: [], batchSize: 1, estimates: true,
  notes: ['Beta inventory and VAT-inclusive prices. Registrability is unconfirmed.'],
  async check([domain]) {
    const rows = monaRows.parse(await json(monaApi + new URLSearchParams({ q: domain, years: '1' })));
    return rows.map(row => result(row.domain, row.available ? 'available' : 'unavailable',
      'indexed', 'MONA beta search, registration backend not confirmed', row.price_vnd == null ? undefined :
        { currency: 'VND', registrationCost: money(row.price_vnd), exact: false }));
  },
  async suggest(query, tlds, limit) {
    if (query.length > 253 || tlds.join(',').length > 200) return [];
    const params = new URLSearchParams({ q: query, tlds: tlds.join(','), years: '1' });
    return names(monaRows.parse(await json(monaApi + params)), tlds, limit);
  },
});

const netium = defineProvider({
  id: 'netium', name: 'Netium', upstream: 'nask', credentials: ['NETIUM_API_KEY'], batchSize: 1, quotes: true,
  rateLimits: [{ units: 'requests', limit: 120, windowMs: 60_000 }], // Check and optional price count separately.
  async check([domain]) {
    if (!domain.endsWith('.pl')) return [unsupported(domain)];
    const api = 'https://panel.netium.pl/api/v1';
    const call = (path: string, args: object) => json(api + path, post(args, process.env.NETIUM_API_KEY));
    const row = z.object({ name: z.string(), available: z.boolean(), reason: z.string() })
      .parse(await call('/domains/check', { name: domain }));
    if (row.reason === 'registry_error' || row.available && row.reason !== 'available') {
      return [result(row.name, 'failed', 'registry', 'NASK check failed')];
    }
    if (!row.available) return [result(row.name, 'unavailable', 'registry', 'Name unavailable at Netium')];
    const check = result(row.name, 'available', 'registry', 'NASK check through Netium');
    if (sameName(row.name, domain)) {
      try {
        const price = z.object({ operation: z.literal('registration'), name: z.string(), price: decimal })
          .parse(await call('/pricing', { operation: 'registration', period: 1, name: domain }));
        if (sameName(price.name, domain)) check.quote = { currency: 'UNKNOWN', registrationCost: money(price.price),
          note: 'One-year operation price. Netium does not specify currency in this response.' };
      } catch {
        reportPartial('Netium price unavailable');
        check.note += '. Price unavailable';
      }
    }
    return [check];
  },
});

const loveApi = 'https://welovedomains.net/api/v1';
function market() {
  return z.enum(['mx', 'es', 'co', 'pe', 'us', 'ec', 'gt', 'cr', 'do', 'pa', 'sv', 'uy', 'hn', 'ni'])
    .parse(process.env.WELOVEDOMAINS_COUNTRY?.toLowerCase() || 'mx');
}
const plans = z.array(z.object({ plan: z.string(), billing: z.string(), every: z.string(),
  today: z.object({ amount: decimal }), recurring: z.object({ amount: decimal }) }));
function annual(rows: z.infer<typeof plans>, currency: string) {
  const p = rows.find(r => r.plan === 'domainOnly' && r.billing === 'anual' && r.every === 'year');
  if (p) return { currency, registrationCost: money(p.today.amount), renewalCost: money(p.recurring.amount),
    minimumRegistrationYears: 1 };
}
async function loveSearch(query: string) {
  const params = new URLSearchParams({ query, country: market() });
  const response = await json(loveApi + '/domains/search?' + params);
  return z.object({ ok: z.literal(true), data: z.object({ currency,
    results: z.array(candidate.extend({ available: z.boolean().nullable(), plans })) }) }).parse(response).data;
}
const love = defineProvider({
  id: 'welovedomains', name: 'WeLoveDomains', upstream: 'welovedomains',
  credentials: [], optional: ['WELOVEDOMAINS_COUNTRY'], batchSize: 1, quotes: true,
  notes: ['Regional prices default to Mexico. Results may be cached upstream for three minutes.'],
  rateLimits: [{ units: 'requests', limit: 30, windowMs: 60_000 }],
  async check([domain]) {
    if (domain.length > 120) return [result(domain, 'unsupported', 'registrar', 'Query exceeds 120 characters')];
    const data = await loveSearch(domain);
    return data.results.map(r => result(r.domain,
      r.available === null ? 'unknown' : r.available ? 'available' : 'unavailable', 'indexed',
      'Seller search may be cached for three minutes', r.available ? annual(r.plans, data.currency) : undefined));
  },
  async suggest(query, tlds, limit) {
    if (query.length > 120) return [];
    return names((await loveSearch(query)).results, tlds, limit);
  },
  async estimate(tld) {
    if (!['com', 'mx', 'com.mx', 'eu', 'es', 'net', 'co', 'lat', 'app', 'io', 'pe', 'us'].includes(tld)) return null;
    const params = new URLSearchParams({ country: market(), extension: tld, plan: 'domainOnly' });
    const data = await json(loveApi + '/prices?' + params);
    const row = z.object({ ok: z.literal(true), data: z.object({ extensions:
      z.array(z.object({ extension: z.string(), currency, plans })) }) }).parse(data).data.extensions.find(e => e.extension === tld);
    return row ? annual(row.plans, row.currency) ?? null : null;
  },
});

// The reseller publishes a dated price table specifically for readers and
// agents. Its operator offers a separate JSON RDAP service for single names.
const chillFeed = new TtlCache<string>(0);
const chill = defineProvider({
  id: 'chilldomains', name: 'Chill Domains', upstream: 'synergy-wholesale', credentials: [], batchSize: 1,
  explicitOnly: true, bulk: false, cacheMs: 60_000, estimateCacheMs: 3_600_000,
  notes: ['Checks use Digital Greenhouse RDAP. Prices come from the dated Chill Domains AUD tariff.'],
  async check([domain]) {
    const raw = await json('https://digitalgreenhouse.com.au/api/tools/whois-lookup', post({ domain }));
    const data = z.object({ ok: z.literal(true), result: z.object({
      registered: z.boolean(), domain: z.string().optional(),
    }) }).parse(raw);
    const row = data.result;
    const matched = row.domain && sameName(row.domain, domain);
    return [{ ...result(row.domain ?? domain, matched && row.registered ? 'registered' : 'unknown', 'rdap',
      row.registered ? 'Indirect registry object, cached up to 15 minutes' : 'RDAP absence is inconclusive'),
      upstream: 'rdap' }];
  },
  async estimate(tld) {
    const url = 'https://chilldomains.com.au/llms.txt';
    const feed = await chillFeed.getOrLoad(url, () => text(url));
    const asOf = /^Last updated: (\d{4}-\d\d-\d\d)/m.exec(feed)?.[1];
    const table = feed.split(/^## Prices\s*$/m)[1]?.split(/^## /m)[0];
    if (!asOf || !table?.includes('Per year, AUD, including GST')) throw new ProviderError('Invalid price feed');
    for (const line of table.split(/\r?\n/)) {
      const match = /^\| \.([a-z0-9.-]+) \| \$(\d+(?:\.\d+)?) \| (.+) \|$/.exec(line);
      if (match?.[1] !== tld) continue;
      const cost = Number(match[2]);
      const years = match[3].includes('2 years at a time') ? 2 : 1;
      return { currency: 'AUD', registrationCost: cost, renewalCost: cost, totalInitialCost: cost * years,
        minimumRegistrationYears: years, note: 'Chill Domains list including GST, last updated ' + asOf };
    }
    return null;
  },
});

export const regional = [arabyReseller, betadomain, launched, mona, netium, love, chill];
