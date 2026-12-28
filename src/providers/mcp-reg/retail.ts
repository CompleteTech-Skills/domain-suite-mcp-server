import { z } from 'zod';
import { splitDomain } from '../../domain-utils.js';
import { TtlCache } from '../../cache.js';
import { json, ProviderError, readText, reportPartial, request } from '../../http.js';
import type { Price } from '../../types.js';
import { defineProvider, money, result, type CheckResult } from '../base.js';
import { available, candidate, currency, decimal, names, post, sameName, unsupported } from './common.js';

const stableApi = 'https://stabledomains.net/api/v1';
const stableRow = candidate.extend({
  availability: z.enum(['available', 'unknown', 'taken']), years: z.number().int().positive().optional(),
  year1_usd: decimal.nullish(), renewal_usd: decimal.nullish(), total_usd: decimal.nullish(),
  premium: z.boolean().optional(), price_confirmed: z.boolean().optional(), checking: z.boolean().optional(),
});
const stable = defineProvider({
  id: 'stabledomains', name: 'StableDomains', upstream: 'stabledomains',
  batchSize: 50, credentials: [], quotes: true,
  notes: ['Free operations only. Bulk responses can use cached checkout prices.'],
  async check(domains) {
    const single = domains.length === 1;
    const rows = single ? [stableRow.parse(await json(stableApi + '/quote?domain=' + encodeURIComponent(domains[0])))] :
      z.object({ items: z.array(stableRow) }).parse(await json(stableApi + '/availability/bulk', post({ domains }))).items;
    return rows.map(row => {
      const live = single && row.price_confirmed !== false;
      const evidence = live ? 'registry' : 'indexed';
      if (row.checking || row.availability === 'unknown') return result(row.domain, 'unknown', evidence, 'Check pending');
      if (row.availability === 'taken') return result(row.domain, 'unavailable', evidence, 'StableDomains reports taken');
      return result(row.domain, row.premium ? 'premium' : 'available', evidence,
        live ? 'Live registrar quote' : 'Checkout cache, check individually for confirmation', {
          currency: 'USD', registrationCost: money(row.year1_usd), renewalCost: money(row.renewal_usd),
          totalInitialCost: money(row.total_usd), minimumRegistrationYears: row.years,
          premium: row.premium, exact: row.price_confirmed ?? single,
        });
    });
  },
  async estimate(tld) {
    const data = z.object({ tlds: z.array(z.object({ tld: z.string(), min_years: z.number().optional(),
      register_usd: decimal.nullish(), renew_usd: decimal.nullish(), first_term_usd: decimal.nullish() })) })
      .parse(await json(stableApi + '/tlds'));
    const row = data.tlds.find(t => t.tld === tld);
    return row ? { currency: 'USD', minimumRegistrationYears: row.min_years,
      registrationCost: money(row.register_usd), renewalCost: money(row.renew_usd),
      totalInitialCost: money(row.first_term_usd) } : null;
  },
  async suggest(idea, tlds, limit) {
    const data = await json(stableApi + '/suggest', post({ idea, tlds }));
    return names(z.object({ results: z.array(candidate) }).parse(data).results, tlds, limit);
  },
  async resale(query, tlds, limit) {
    const params = new URLSearchParams({ q: query, limit: String(Math.min(limit, 25)) });
    if (tlds.length === 1) params.set('tld', tlds[0]);
    const data = await json(stableApi + '/drops?' + params);
    const { items } = z.object({ items: z.array(candidate.extend({ drops_at: z.string().datetime().nullish(),
      signals_checked: z.string().datetime().nullish() })) }).parse(data);
    // price_usd is a registration price and value_usd is a valuation. Neither is an asking price.
    return items.map(i => ({ domain: i.domain, kind: 'expiring', endsAt: i.drops_at ?? undefined,
      asOf: i.signals_checked ?? undefined }));
  },
});

const domainNrg = defineProvider({
  id: 'domainnrg', name: 'DomainNRG', upstream: 'domainnrg', batchSize: 1, credentials: [],
  rateLimits: [{ units: 'requests', limit: 60, windowMs: 60_000 }],
  async estimate(tld) {
    const data = z.object({ asOf: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), currency: z.literal('USD'),
      tlds: z.array(z.object({ tld: z.string(), first: decimal.nullish(), minYears: z.number().optional(),
        list: decimal.nullish(), renew: decimal.nullish(), transfer: decimal.nullish() })) })
      .parse(await json('https://www.domainnrg.com/agent/prices.json'));
    const row = data.tlds.find(r => r.tld === tld);
    if (!row) return null;
    const annual = row.minYears === 1;
    return { currency: data.currency, registrationCost: annual ? money(row.first) : undefined,
      reportedAmount: annual ? undefined : money(row.first), renewalCost: annual ? money(row.renew) : undefined,
      transferCost: money(row.transfer), minimumRegistrationYears: row.minYears,
      promotion: Number(row.first ?? Infinity) < Number(row.list) ? 'Below list price' : undefined,
      note: 'Public first-term price feed dated ' + data.asOf };
  },
});

const hokuApi = 'https://www.hokuhost.com/api/v1';
const hokuGroup = z.object({ ok: z.literal(true).optional(), name: z.string(),
  results: z.array(candidate.extend({ status: z.enum(['available', 'taken', 'premium_not_offered',
    'not_allowed', 'not_offered_now', 'unknown']), price_usd: decimal.nullish() })) });
const hoku = defineProvider({
  id: 'hokuhost', name: 'HokuHost', upstream: 'hokuhost',
  credentials: [], batchSize: 20, quotes: true, bulk: false,
  notes: ['Native batches cover up to 20 extensions of the same label.'],
  async check(domains) {
    const grouped = new Map<string, string[]>();
    for (const domain of domains) {
      const { sld, tld } = splitDomain(domain);
      grouped.set(sld, [...(grouped.get(sld) ?? []), tld]);
    }
    const rows: CheckResult[] = [];
    for (const [name, tlds] of grouped) {
      const params = new URLSearchParams({ name, tlds: tlds.join(',') });
      let group;
      try { group = hokuGroup.parse(await json(hokuApi + '/check?' + params)); }
      catch (error) {
        if (!rows.length) throw error;
        // Keep completed labels if a later request runs out of budget.
        reportPartial('HokuHost did not complete all label groups');
        break;
      }
      if (name !== group.name.toLowerCase()) continue;
      for (const row of group.results) {
        if (!tlds.some(tld => sameName(row.domain, name + '.' + tld))) continue;
        const status = { available: 'available', taken: 'unavailable', premium_not_offered: 'restricted',
          not_allowed: 'restricted', not_offered_now: 'unsupported', unknown: 'unknown' } as const;
        rows.push(result(row.domain, status[row.status], 'registrar', 'HokuHost search: ' + row.status,
          row.status === 'available' && row.price_usd != null ? { currency: 'USD',
            registrationCost: money(row.price_usd), renewalCost: money(row.price_usd) } : undefined));
      }
    }
    return rows;
  },
  async estimate(tld) {
    const { per_year } = z.object({ per_year: z.record(decimal) }).parse(await json(hokuApi + '/prices'));
    const amount = money(per_year[tld]);
    return amount !== undefined ? { currency: 'USD', registrationCost: amount, renewalCost: amount } : null;
  },
});

// These keyword APIs document a list of candidate names without promising
// an envelope field name. Accept only a single bounded list of FQDNs or
// records with a domain field. Never mine prose, URLs or arbitrary text.
function oneList(data: unknown) {
  const lists = Array.isArray(data) ? [data] : Object.values(z.record(z.unknown()).parse(data)).filter(Array.isArray);
  if (lists.length !== 1) throw new ProviderError('No unambiguous name list');
  return lists[0];
}
function suggestions(data: unknown, tlds: string[], limit: number) {
  const rows = z.array(z.union([candidate, z.string().transform(domain => ({ domain }))])).max(1000).parse(oneList(data));
  return names(rows, tlds, limit);
}

const agentSearch = defineProvider({
  id: 'agentdomainsearch', name: 'Agent Domain Search', upstream: 'agentdomainsearch',
  credentials: [], batchSize: 1, quotes: true,
  async check([domain]) {
    const data = await json('https://agentdomainsearch.com/' + encodeURIComponent(domain));
    const row = available.extend({ price: decimal.nullish(), currency: z.literal('USDC').optional(),
      min_period: z.number().int().positive().optional() }).parse(data);
    const amount = money(row.price);
    return [result(row.domain, row.available ? 'available' : 'unavailable', 'registrar',
      'Agent Domain Search, registry freshness unspecified', row.available && row.currency && amount !== undefined ? {
        currency: row.currency, registrationCost: amount, minimumRegistrationYears: row.min_period,
        totalInitialCost: row.min_period ? amount * row.min_period : undefined,
      } : undefined)];
  },
  async suggest(query, tlds, limit) {
    const params = new URLSearchParams({ q: query, tld: tlds.join(',') });
    return suggestions(await json('https://agentdomainsearch.com/suggest?' + params), tlds, limit);
  },
});

const namepiqApi = 'https://api.namepiq.com/v1/domains';
const namepiq = defineProvider({
  id: 'namepiq', name: 'Namepiq', upstream: 'namepiq', credentials: [], batchSize: 1, quotes: true,
  notes: ['Uses the public one-year quote. A price alone does not confirm availability.'],
  async check([domain]) {
    let verdict: boolean | undefined;
    try {
      const raw = await json(namepiqApi + '/search?' + new URLSearchParams({ q: domain }));
      const single = available.safeParse(raw);
      const rows = single.success ? [single.data] : z.array(available).max(1000).parse(oneList(raw));
      const matches = rows.filter(r => sameName(r.domain, domain));
      if (matches.length === 1) verdict = matches[0].available;
    } catch { /* A one-year quote can still be useful without availability. */ }
    if (verdict === false) return [result(domain, 'unavailable', 'registrar', 'Namepiq search reports unavailable')];
    const check = result(domain, verdict ? 'available' : 'unknown', 'registrar',
      'Namepiq search, registry freshness unspecified');
    if (verdict === undefined) reportPartial('Namepiq did not return an unambiguous search result');
    const params = new URLSearchParams({ domain, years: '1' });
    try {
      const raw = await json(namepiqApi + '/quote?' + params);
      const data = z.object({ domain: z.string().optional(), currency, amount_minor: z.number().int().safe().nonnegative(),
        years: z.literal(1).optional(), available: z.boolean().optional() }).parse(raw);
      if (data.domain && !sameName(data.domain, domain)) throw new ProviderError('Mismatched quote');
      if (data.available === false) {
        return [result(domain, verdict ? 'unknown' : 'unavailable', 'registrar', verdict ?
          'Conflicting Namepiq search and quote' : 'Namepiq quote reports unavailable')];
      }
      const exponent = new Intl.NumberFormat('en', { style: 'currency', currency: data.currency })
        .resolvedOptions().maximumFractionDigits;
      if (exponent === undefined || !Intl.supportedValuesOf('currency').includes(data.currency)) {
        throw new ProviderError('Unknown currency exponent');
      }
      check.quote = { currency: data.currency, registrationCost: data.amount_minor / 10 ** exponent,
        minimumRegistrationYears: 1 };
    } catch {
      reportPartial('Namepiq one-year price unavailable');
      if (!verdict) return [result(domain, 'failed', 'registrar', 'No usable search or quote from Namepiq')];
    }
    return [check];
  },
  async suggest(query, tlds, limit) {
    const params = new URLSearchParams({ q: query, tlds: tlds.join(',') });
    return suggestions(await json(namepiqApi + '/suggest?' + params), tlds, limit);
  },
});

const fairApi = 'https://api.fairverra.com/v1';
const amount = z.object({ currency, amount: decimal }).nullish();
const fairPrices = z.object({ register: amount, renewal: amount, transfer: amount });
function fairPrice(data: z.infer<typeof fairPrices>, years?: number): Price | undefined {
  if (!data.register) return;
  const { currency } = data.register;
  return { currency, reportedAmount: money(data.register.amount),
    registrationCost: years === 1 ? money(data.register.amount) : undefined, minimumRegistrationYears: years,
    renewalCost: data.renewal?.currency === currency ? money(data.renewal.amount) : undefined,
    transferCost: data.transfer?.currency === currency ? money(data.transfer.amount) : undefined,
    feesIncluded: false, note: 'Settlement prices excluding VAT', exact: false };
}
const fairverra = defineProvider({
  id: 'fairverra', name: 'Fairverra', upstream: 'openprovider', batchSize: 1, credentials: [],
  optional: ['FAIRVERRA_API_KEY'], explicitOnly: true, bulk: false,
  rateLimits: [{ units: 'requests', limit: 10, windowMs: 60_000 },
    { units: 'requests', limit: 100, windowMs: 86_400_000 }],
  notes: ['One name only. Catalog prices require pricing:read. Check prices exclude VAT.'],
  async check([domain]) {
    const data = await json(fairApi + '/domains/check', post({ domain }, process.env.FAIRVERRA_API_KEY));
    const r = available.extend({ source: z.enum(['registrar', 'dns', 'registry_rdap']), premium: z.boolean(),
      status: z.string(), prices: fairPrices.nullish() }).parse(data);
    if (r.source === 'dns') return [result(r.domain, 'unknown', 'dns', 'Delegation observed')];
    if (r.source === 'registry_rdap') return [result(r.domain, r.available ? 'unknown' : 'unavailable',
      'rdap', 'Registry RDAP arbitration cannot establish availability')];
    return [result(r.domain, r.available ? r.premium ? 'premium' : 'available' : 'unavailable',
      'registrar', 'Fairverra registrar verdict before tax', r.prices ? fairPrice(r.prices) : undefined)];
  },
  async estimate(tld) {
    if (!process.env.FAIRVERRA_API_KEY) return null;
    const data = await json(fairApi + '/pricing/extensions',
      { headers: { Authorization: 'Bearer ' + process.env.FAIRVERRA_API_KEY } });
    const { extensions } = z.object({ extensions: z.array(z.object({ extension: z.string(), prices: fairPrices,
      period_years: z.object({ min: z.number() }) })) }).parse(data);
    const row = extensions.find(r => r.extension === tld);
    return row ? fairPrice(row.prices, row.period_years.min) ?? null : null;
  },
});

const vikings = 'https://api.aivikings.ai';
const catalog = z.object({ tld: z.string(), currency, first_year_price: decimal,
  minimum_registration_years: z.number().int().positive(), renewal_price: decimal.nullish(),
  transfer_price: decimal.nullish(), promo_active: z.boolean().optional() });
const fresh = z.object({ stale: z.literal(false), expires_at: z.string().datetime({ offset: true })
  .refine(value => Date.parse(value) > Date.now()) });

function vikingPrice(row: z.infer<typeof catalog>): Price {
  return { currency: row.currency, registrationCost: money(row.first_year_price),
    minimumRegistrationYears: row.minimum_registration_years, renewalCost: money(row.renewal_price),
    transferCost: money(row.transfer_price), promotion: row.promo_active ? 'Active promotion' : undefined };
}

async function vikingQuote(domain: string): Promise<CheckResult> {
  const response = await request(vikings + '/pricing/v1/quote?domain=' + encodeURIComponent(domain), {}, [404, 409]);
  const value = JSON.parse(await readText(response));
  if (response.status === 404 && value?.error === 'unsupported_tld') return unsupported(domain);
  if (response.status === 409 && value?.error === 'domain_unavailable') {
    return result(domain, 'unavailable', 'registrar', 'AiVikings quote unavailable');
  }
  if (!response.ok) throw new ProviderError('Unexpected quote status');
  const data = fresh.merge(catalog).merge(candidate).extend({ is_premium: z.boolean(),
    registration_prices: z.array(z.object({ period_years: z.number(), price: decimal })) }).parse(value);
  const selected = data.registration_prices.find(p => p.period_years === data.minimum_registration_years);
  return result(data.domain, data.is_premium ? 'premium' : 'available', 'indexed',
    'Cached quote, registry check requires AiVikings token',
    { ...vikingPrice(data), totalInitialCost: money(selected?.price), premium: data.is_premium });
}

const aivikings = defineProvider({
  id: 'aivikings', name: 'AiVikings', upstream: 'aivikings',
  credentials: [], optional: ['AIVIKINGS_TOKEN'], bulkCredentials: ['AIVIKINGS_TOKEN'], batchSize: 50, quotes: true,
  notes: ['Token needed for native registry checks. Public quotes alone are inconclusive.'],
  async check(domains) {
    const token = process.env.AIVIKINGS_TOKEN;
    if (!token) {
      const checks: CheckResult[] = [];
      for (const domain of domains) {
        try {
          const priced = await vikingQuote(domain);
          if (sameName(priced.domain, domain)) checks.push(priced);
        }
        catch (error) {
          if (!checks.length) throw error;
          reportPartial('AiVikings public quotes incomplete');
          break;
        }
      }
      return checks;
    }
    const data = await json(vikings + '/v1/domains/check', post({ domains }, token));
    const rows = z.object({ domains: z.array(candidate.extend({ status: z.string() })) }).parse(data).domains;
    const checks = rows.map(row => {
      if (row.status === 'available') return result(row.domain, 'available', 'registry', 'AiVikings registry confirmation');
      if (row.status === 'invalid') return unsupported(row.domain);
      return result(row.domain, 'unknown', 'registrar', 'No affirmative registry verdict');
    });
    if (domains.length === 1 && checks.length === 1 && checks[0].status === 'available' &&
        sameName(checks[0].domain, domains[0])) {
      try {
        const priced = await vikingQuote(domains[0]);
        if (!sameName(priced.domain, domains[0])) throw new ProviderError('Mismatched AiVikings quote');
        if (priced.status === 'unavailable') {
          reportPartial('AiVikings returned conflicting availability');
          return [result(domains[0], 'unknown', 'registry', 'Registry check was positive but the quote reports taken')];
        }
        if (priced.status === 'unsupported') return [priced];
        if (priced.quote) {
          checks[0].quote = priced.quote;
          if (priced.quote.premium) checks[0].status = 'premium';
        }
      } catch {
        reportPartial('AiVikings price unavailable');
        checks[0].note += '. Price unavailable';
      }
    }
    return checks;
  },
  async estimate(tld) {
    const { prices } = fresh.extend({ prices: z.array(catalog) }).parse(await json(vikings + '/pricing/v1/prices'));
    const row = prices.find(p => p.tld === '.' + tld);
    return row ? vikingPrice(row) : null;
  },
});

// Same contract as the hosted @clize/clize CLI's domainSearch method.
// Clize can mark up a platform-funded registration. The returned registrar
// identifies the upstream per name, not a second independent observation.
const clize = defineProvider({
  id: 'clize', name: 'Clize', upstream: 'clize', credentials: ['CLIZE_API_KEY'], batchSize: 10, quotes: true,
  notes: ['Hosted CLI API. Underlying registrar can be Vercel or Cloudflare.'],
  async check(domains) {
    const data = await json('https://api.clize.ai/v1/domain/search', post({ domains }, process.env.CLIZE_API_KEY));
    const rows = z.array(available.extend({ registrar: z.enum(['vercel', 'cloudflare']).optional(),
      registrationCost: decimal.nullish(), renewalCost: decimal.nullish(), currency: currency.nullish(),
      reason: z.string().nullish() })).parse(data);
    return rows.map(r => {
      const upstream = r.registrar;
      if (!upstream || r.reason && !r.available) {
        return { ...result(r.domain, 'unknown', 'registrar', 'Clize did not return a definite answer'), upstream };
      }
      // Vercel quotes an initial term. Cloudflare reports annual prices.
      const quote = r.available && r.currency ? { currency: r.currency, renewalCost: money(r.renewalCost),
        ...upstream === 'vercel' ? { totalInitialCost: money(r.registrationCost) }
          : { registrationCost: money(r.registrationCost) } } : undefined;
      return { ...result(r.domain, r.available ? 'available' : 'unavailable', 'registry',
        'Clize routed registrar check', quote), upstream };
    });
  },
});

const domainEthos = defineProvider({
  id: 'domainethos', name: 'DomainEthos', upstream: 'domainethos', credentials: [],
  optional: ['DOMAINETHOS_AGENT_KEY'], suggestCredentials: ['DOMAINETHOS_AGENT_KEY'], batchSize: 1,
  notes: ['Marketplace lookup is public. Registration suggestions require a separate agent key.'],
  async suggest(query, tlds, limit) {
    const key = process.env.DOMAINETHOS_AGENT_KEY;
    if (!key) throw new ProviderError('Missing DomainEthos agent key');
    const raw = await json('https://api.domainethos.com/v1/agent/domains/search', {
      ...post({ query, tlds }), headers: { 'X-API-Key': key, 'Content-Type': 'application/json' },
    });
    return suggestions(raw, tlds, limit);
  },
  async resale(query, tlds, limit) {
    const params = new URLSearchParams({ q: query, limit: String(limit) });
    if (tlds.length === 1) params.set('tld', tlds[0]);
    const data = await json('https://api.domainethos.com/v1/listings/search?' + params);
    // The dashboard allows non-USD listings even though the listing creation
    // API only accepts USD. Do not assume a currency for marketplace results.
    return z.array(candidate.extend({ listed_price: decimal.nullish(), minimum_offer: decimal.nullish(),
      currency: currency.nullish() })).max(100).parse(oneList(data))
      .map(r => ({ domain: r.domain, price: money(r.listed_price), minimumOffer: money(r.minimum_offer),
        currency: r.currency ?? 'UNKNOWN', kind: 'marketplace' }));
  },
});

const dnaCatalog = new TtlCache<unknown>(0);
const dna = defineProvider({
  id: 'domainnameapi-public', name: 'Domain Name API public tiers', upstream: 'domainnameapi',
  credentials: [], batchSize: 1, estimateCacheMs: 3_600_000,
  async estimate(tld) {
    const url = 'https://www.domainnameapi.com/data/tldinfo.json';
    const rows = z.array(z.object({ Tld: z.string(), MinPeriod: z.number().optional() }).passthrough())
      .parse(await dnaCatalog.getOrLoad(url, () => json(url)));
    const row = rows.find(r => r.Tld === tld);
    if (!row) return null;
    const annual = row.MinPeriod === 1;
    // The Premium label describes the reseller account, not the name.
    return [['Res', 'Reseller'], ['Prem', 'Premium'], ['Plat', 'Platinum']].flatMap(([key, tier]) => {
      const cost = money(row['Price_' + key + '_Registration']);
      if (cost === undefined) return [];
      return [{ currency: 'USD', registrationCost: annual ? cost : undefined,
        reportedAmount: annual ? undefined : cost, minimumRegistrationYears: row.MinPeriod,
        renewalCost: annual ? money(row['Price_' + key + '_Renew']) : undefined,
        transferCost: money(row['Price_' + key + '_Transfer']),
        seller: 'Domain Name API ' + tier, note: tier + ' reseller tier, public tariff' }];
    });
  },
});

export const retail = [stable, domainNrg, hoku, agentSearch, namepiq, fairverra, aivikings, clize, domainEthos, dna];
