/** First-party branding tools with domain-level evidence. Ignore overall brand verdicts. */
import { z } from 'zod';
import { normalizeDomain, splitDomain } from '../domain-utils.js';
import { json } from '../http.js';
import { defineProvider, result, type CheckResult, type SearchProvider } from './base.js';

const timestamp = z.string().datetime({ offset: true });
const post = (body: object, headers: Record<string, string> = {}): RequestInit => ({
  method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
});

function rdap(domain: string, status: 'free' | 'taken' | 'unknown', checkedAt?: string): CheckResult {
  const row = status === 'taken'
    ? result(domain, 'unavailable', 'rdap', 'Brand search reports the domain taken.')
    : result(domain, 'unknown', 'rdap', status === 'free'
      ? 'No registration observed. Confirm with a registrar.'
      : 'Registry lookup inconclusive.');
  return { ...row, checkedAt };
}

const scoutBase = 'https://api.scoutmyname.com/api/v1/domains/';
const scout = defineProvider({
  id: 'scout-my-name', name: 'Scout My Name', upstream: 'iana-rdap', credentials: [], batchSize: 1,
  // A shared cap no higher than the stricter of the two REST endpoint quotas.
  rateLimits: [{ units: 'requests', limit: 10, windowMs: 60_000 }],
  notes: ['Descriptions may be shared with OpenAI and Mixpanel. Label checks use RDAP.'],
  async suggest(query, tlds, limit) {
    if (query.split(/\s+/).length > 250) return [];
    const data = await json(scoutBase + 'suggest', post({
      description: query, tlds: tlds.map(tld => '.' + tld), max_results: Math.min(10, limit),
    }));
    const suggestions = z.array(z.object({
      domain: z.string(), tld: z.string(), is_available: z.boolean(),
    })).max(10).parse(data?.suggestions);
    return suggestions.flatMap(row => {
      const tld = row.tld.toLowerCase().replace(/^\./, '');
      if (!row.is_available || !tlds.includes(tld)) return [];
      const name = row.domain.includes('.') ? row.domain : row.domain + '.' + tld;
      return name.toLowerCase().endsWith('.' + tld) ? [name] : [];
    });
  },
  async check([domain]) {
    const row = z.object({
      domain: z.string().optional(), status: z.enum(['free', 'taken', 'unknown']), checked_at: timestamp.optional(),
    }).parse(await json(scoutBase + 'check/' + encodeURIComponent(domain)));
    if (row.domain && normalizeDomain(row.domain) !== domain) return [];
    return [rdap(domain, row.status, row.checked_at)];
  },
});

const cnbBase = 'https://api.checknewbrands.com/api/v1/';
const checkNewBrands = defineProvider({
  id: 'checknewbrands', name: 'CheckNewBrands public', upstream: 'checknewbrands',
  credentials: [], batchSize: 1, maxRequests: 5,
  rateLimits: [
    { units: 'requests', limit: 5, windowMs: 60_000 },
    { units: 'requests', limit: 10, windowMs: 3_600_000 },
  ],
  notes: ['The public report checks a regional set of extensions and social handles. Edge caching applies.'],
  async suggest(query, tlds, limit) {
    if (query.length > 40) return [];
    const params = new URLSearchParams({ name: query, industry: 'general' });
    const body = await json(cnbBase + 'public/suggestions?' + params);
    const items = z.array(z.object({ name: z.string() })).max(16).parse(body?.data?.suggestions);
    return items.flatMap(({ name }) => /^[a-z0-9-]{1,63}$/i.test(name)
      ? tlds.map(tld => name + '.' + tld) : []).slice(0, limit);
  },
  async check([domain]) {
    const { sld } = splitDomain(domain);
    if (sld.length < 2 || sld.length > 30 || sld.startsWith('xn--')) {
      return [result(domain, 'unsupported', 'indexed', 'Requires a 2–30 character brand label.')];
    }
    const response = await json(cnbBase + 'public/check', post({ name: sld }));
    const data = z.object({
      name: z.string(), checkedAt: timestamp.optional(),
      domains: z.array(z.object({ fullDomain: z.string(), available: z.boolean() })),
    }).parse(response?.data);
    if (data.name.toLowerCase() !== sld) return [];
    const rows = data.domains.filter(d => normalizeDomain(d.fullDomain) === domain);
    if (!rows.length) return [result(domain, 'unsupported', 'indexed', 'Outside the regional public report.')];
    return rows.map(d => ({ ...result(domain, d.available ? 'unknown' : 'unavailable', 'indexed',
      d.available ? 'Cached report found no registration.' : 'Cached report indicates taken.'),
      checkedAt: data.checkedAt }));
  },
});

// The business API takes a cross-product of labels and extensions. Group by
// extension to avoid disclosing unrelated combinations or spending extra checks.
const businessTlds = new Set(['com', 'net', 'org', 'com.br', 'io', 'app', 'ai', 'tech', 'dev', 'co', 'me']);
const checkNewBrandsBusiness = defineProvider({
  id: 'checknewbrands-business', name: 'CheckNewBrands Business', upstream: 'checknewbrands',
  credentials: ['CHECKNEWBRANDS_API_KEY'], metered: true, batchSize: 10,
  // Charge each domain as a request. Even a mixed-suffix batch fits the
  // published request windows across one-shot CLI bridge invocations.
  rateLimits: [
    { units: 'domains', limit: 100, windowMs: 60_000 },
    { units: 'domains', limit: 1000, windowMs: 3_600_000 },
  ],
  notes: ['Includes brand checks. One API request per extension and at most ten labels per call.'],
  async check(domains) {
    const checks: CheckResult[] = [];
    const groups = new Map<string, string[]>();
    for (const domain of domains) {
      const { sld, tld } = splitDomain(domain);
      if (!businessTlds.has(tld) || sld.length < 3 || sld.length > 30 || sld.startsWith('xn--')) {
        checks.push(result(domain, 'unsupported', 'rdap', 'Label or extension outside the Business API schema.'));
        continue;
      }
      groups.set(tld, [...groups.get(tld) ?? [], sld]);
    }
    for (const [tld, names] of groups) {
      const body = await json(cnbBase + 'check', post({
        names, domainExtensions: ['.' + tld], platforms: [],
      }, { 'X-API-Key': process.env.CHECKNEWBRANDS_API_KEY! }));
      const data = z.object({
        adRequired: z.boolean().optional(), results: z.array(z.unknown()).max(10),
      }).parse(body?.data);
      if (data.adRequired) throw new Error('Business quota unavailable');
      for (const entry of data.results) {
        const parsed = z.object({
          name: z.string(), domains: z.array(z.object({ extension: z.string(), available: z.boolean() })),
        }).safeParse(entry);
        if (!parsed.success || !names.includes(parsed.data.name.toLowerCase())) continue;
        for (const row of parsed.data.domains) {
          if (row.extension.toLowerCase() === '.' + tld) {
            checks.push(rdap(parsed.data.name + '.' + tld, row.available ? 'free' : 'taken'));
          }
        }
      }
    }
    return checks;
  },
});

const namedrop = defineProvider({
  id: 'namedrop', name: 'Namedrop', upstream: 'namedrop', credentials: ['NAMEDROP_API_KEY'],
  metered: true, explicitOnly: true, bulk: false, batchSize: 1, maxRequests: 1,
  notes: ['One .com only. Each request costs 10 credits, including trademark and meaning checks. Screening only. No legal advice.'],
  async check([domain]) {
    const { sld, tld } = splitDomain(domain);
    if (tld !== 'com' || !/^[a-z]+$/.test(sld)) {
      return [result(domain, 'unsupported', 'indexed', 'Requires a single alphabetic .com label.')];
    }
    // Reuse in other services requires the API. Never substitute the free MCP.
    const body = await json('https://namedrop.cc/api/v1/check', post({ name: sld }, {
      Authorization: 'Bearer ' + process.env.NAMEDROP_API_KEY!,
    }));
    const data = z.object({
      endpoint: z.literal('check'), name: z.string(), checked_at: timestamp,
      domain: z.object({ line: z.string().max(1024), status: z.enum(['OK', 'Watch', 'Problem', 'Not checked']) }),
    }).parse(body);
    if (data.name.toLowerCase() !== sld) return [];
    if (data.domain.status === 'Not checked') return [result(domain, 'unknown', 'indexed', 'Domain not checked.')];
    // Match only the documented domain-level statement for this exact name.
    const match = /^([a-z]+\.com) is (taken|available)(?:[,.]|$)/i.exec(data.domain.line);
    if (!match || match[1].toLowerCase() !== domain) return [];
    const taken = match[2].toLowerCase() === 'taken';
    return [{ ...result(domain, taken ? 'unavailable' : 'unknown', 'indexed',
      taken ? 'Namedrop screening indicates taken.' : 'Namedrop screening found no registration.'),
      checkedAt: data.checked_at }];
  },
});

const hivexBase = 'https://hivex.si/api/v1/';
const hivex = defineProvider({
  id: 'hivex', name: 'Hivex', upstream: 'hivex', credentials: [], batchSize: 1,
  rateLimits: [{ units: 'requests', limit: 30, windowMs: 60_000 }],
  notes: ['The .si suggestion index refreshes approximately every 30 minutes. Live checks use DNS and RDAP.'],
  async suggest(query, tlds, limit) {
    const word = query.toLowerCase().replace(/\s+/g, '');
    if (!tlds.includes('si') || !/^[a-z0-9-]{1,30}$/.test(word)) return [];
    const params = new URLSearchParams({ q: word, limit: String(Math.min(limit, 100)) });
    const data = await json(hivexBase + 'names?' + params);
    const rows = z.array(z.object({
      domain: z.string(), status: z.enum(['free', 'likely_free']),
    })).max(100).parse(data?.results);
    return rows.map(row => row.domain).filter(name => name.toLowerCase().endsWith('.si'));
  },
  async check([domain]) {
    const row = z.object({
      domain: z.string(), status: z.enum(['registered', 'available', 'unknown']), checked_at: timestamp,
      registered_at: timestamp.nullish(),
    }).parse(await json(hivexBase + 'check?' + new URLSearchParams({ domain })));
    if (normalizeDomain(row.domain) !== domain) return [];
    const registered = row.status === 'registered';
    return [{
      ...result(domain, registered ? (row.registered_at ? 'registered' : 'unavailable') : 'unknown', 'rdap',
        registered ? 'Hivex reports a registration via RDAP or DNS.' : 'RDAP and DNS cannot confirm availability.'),
      checkedAt: row.checked_at,
    }];
  },
  async resale(query, tlds, limit) {
    // Hivex publishes the whole premium list. The search term stays local.
    const feed = await json(hivexBase + 'premium');
    const rows = z.array(z.unknown()).parse(feed?.domains);
    const listings = [];
    const offer = z.object({
      domain: z.string(), price_usd: z.number().int().positive().nullable(),
      min_offer_usd: z.number().int().positive().nullish(), buy: z.enum(['buy_now_or_offer', 'offer_only']),
    });
    for (const row of rows) {
      const parsed = offer.safeParse(row);
      if (!parsed.success) continue;
      const { domain: name, buy, price_usd, min_offer_usd } = parsed.data;
      let domain;
      try { domain = normalizeDomain(name); } catch { continue; }
      if (!domain.includes(query.toLowerCase()) || (tlds.length && !tlds.includes(splitDomain(domain).tld))) continue;
      listings.push({ domain, kind: buy, price: buy === 'buy_now_or_offer' ? price_usd ?? undefined : undefined,
        minimumOffer: min_offer_usd ?? undefined, currency: 'USD' });
      if (listings.length === limit) break;
    }
    return listings;
  },
});

export const providers: SearchProvider[] = [scout, checkNewBrands, checkNewBrandsBusiness, namedrop, hivex];
