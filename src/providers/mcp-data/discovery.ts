import { z } from 'zod';
import { TtlCache } from '../../cache.js';
import { normalizeDomain } from '../../domain-utils.js';
import { json, reportPartial } from '../../http.js';
import { defineProvider, money, result } from '../base.js';
import { callMcp } from '../mcp/client.js';
import { candidates } from '../mcp/names.js';

// Some services specify rows and vocabulary without fixing the name of
// the surrounding result list. Only accept one unambiguous typed collection.
// Never scan arbitrary text, metadata, instructions, links or nested objects.
export function collection<T extends z.ZodTypeAny>(value: unknown, row: T, limit: number): z.output<T>[] {
  const list = z.array(row).max(limit);
  if (Array.isArray(value)) return list.parse(value);
  const envelope = z.record(z.unknown()).parse(value);
  if (envelope.error || envelope.ok === false || envelope.success === false) throw new Error('Search failed');
  const single = row.safeParse(envelope);
  if (single.success) return [single.data];
  const arrays = Object.values(envelope).filter(Array.isArray);
  const matching = arrays.flatMap(a => {
    const parsed = list.safeParse(a);
    return parsed.success && parsed.data.length ? [parsed.data] : [];
  });
  if (matching.length === 0 && arrays.length === 1 && !arrays[0].length) return [];
  if (matching.length !== 1) throw new Error('Unrecognized or ambiguous search result');
  return matching[0];
}

const domain = z.string().min(3).max(254).transform((value, ctx) => {
  try { return normalizeDomain(value); } catch {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Invalid candidate' });
    return z.NEVER;
  }
});
const named = z.union([domain, z.object({ domain }).transform(row => row.domain),
  z.object({ name: domain }).transform(row => row.name)]);
export function namedCandidates(value: unknown, limit: number) {
  return collection(value, named, 250).slice(0, limit);
}

const moon = 'https://domainintelligence.mooninc.ai/api/v1/';
const moonRow = z.object({
  domain, status: z.enum(['available', 'registered', 'unknown', 'reserved', 'invalid', 'premium']), premium: z.boolean().optional(),
});
export const mooninc = defineProvider({
  id: 'mooninc', name: 'Domain Intelligence by Moon Inc.', upstream: 'vercel', credentials: [], batchSize: 50,
  rateLimits: [{ units: 'requests', limit: 60, windowMs: 60_000 }],
  notes: ['Shares Vercel and registry data. Do not harvest or resell searches.'],
  async check(domains) {
    const reply = await json(moon + 'check', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ domains }),
    });
    return collection(reply, moonRow, 50).map(r => {
      const status = r.status === 'invalid' ? 'unsupported' : r.status === 'available' && r.premium ? 'premium' : r.status;
      return result(r.domain, status, 'registry', 'Moon Inc. live registrar check with registry verification');
    });
  },
  async suggest(query, tlds, limit) {
    const params = new URLSearchParams({ name: z.string().max(60).parse(query),
      tlds: tlds.join(','), limit: String(Math.min(limit, 50)) });
    return namedCandidates(await json(moon + 'suggest?' + params), limit);
  },
});

const bonadeedBase = 'https://www.bonadeed.com/api/v1/';
const bonaStatus = z.object({
  name: domain, status: z.enum(['available_to_register', 'registered_not_for_sale', 'for_sale', 'unknown']),
});
export const bonadeed = defineProvider({
  id: 'bonadeed', name: 'Bonadeed', upstream: 'bonadeed', credentials: [], batchSize: 25, requestsPerBatch: 8,
  rateLimits: [{ units: 'requests', limit: 60, windowMs: 60_000 }],
  async check(names) {
    return callMcp({ id: 'bonadeed', tool: 'check_domains', url: 'https://www.bonadeed.com/mcp' }, { names },
      data => collection(data, bonaStatus, 25).map(row => result(row.name,
        ['registered_not_for_sale', 'for_sale'].includes(row.status) ? 'unavailable' : 'unknown',
        'indexed', 'Bonadeed marketplace status: ' + row.status)));
  },
  async suggest(idea, tlds, limit) {
    const data = await json(bonadeedBase + 'brief', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idea, endings: tlds.slice(0, 5) }) });
    return namedCandidates(data?.free_to_register, limit);
  },
  async resale(query, _tlds, limit) {
    const data = await json(bonadeedBase + 'search?' + new URLSearchParams({ q: query }));
    return collection(data, z.object({ name: domain, price_usd: z.number().positive() }), 250).slice(0, limit)
      .map(r => ({ domain: r.name, kind: 'buy_now', price: r.price_usd, currency: 'USD' }));
  },
});

const kicksRow = z.object({
  domain, status: z.enum(['available', 'registered', 'premium', 'aftermarket', 'unknown']),
  registration_price: z.unknown().transform(money), renewal_price: z.unknown().transform(money),
  premium: z.boolean().optional(), currency: z.string().regex(/^[A-Z]{3}$/).optional(),
  registration_url: z.string().nullish(),
});
const urlFor = (domain: string) => 'https://domainkicks.com/r/' + domain;
const disclosure = 'DomainKicks may earn a Dynadot affiliate commission at no extra cost.';
const kicksCache = new TtlCache<z.output<typeof kicksRow>[]>(300_000, 128);
function cachedKicks(url: string, size: number) {
  return kicksCache.getOrLoad(url, async () => collection(await json(url), kicksRow, size).filter(row =>
    row.registration_url ? urlFor(row.domain) === row.registration_url : !['available', 'premium'].includes(row.status)));
}
function kicksChecks(names: string[]) {
  return cachedKicks('https://domainkicks.com/check/' + names.join(',') + '?format=json', 50);
}

export const kicks = defineProvider({
  id: 'domainkicks', name: 'DomainKicks', upstream: 'dynadot', credentials: [], batchSize: 50, bulk: false,
  estimates: true, notes: [disclosure, 'Interactive research only. No bulk scraping. Five-minute cache.'],
  concurrency: 1, rateLimits: [{ units: 'requests', limit: 60, windowMs: 3_600_000 }],
  suggestionCredit: urlFor,
  async check(domains) {
    return (await kicksChecks(domains)).map(r => {
      const sale = r.status === 'aftermarket';
      const note = r.registration_url ? disclosure + ' ' + r.registration_url : 'Cached DomainKicks search result';
      return result(r.domain, sale || r.status === 'registered' ? 'unavailable' : 'unknown', 'indexed', note,
        r.registration_price === undefined || !['available', 'premium'].includes(r.status) ? undefined : {
          currency: r.currency ?? 'UNKNOWN', registrationCost: r.registration_price,
          renewalCost: r.renewal_price, premium: r.premium, exact: false,
        });
    });
  },
  async suggest(query, tlds, limit) {
    const params = new URLSearchParams({ kw: z.string().min(1).max(48).parse(query),
      tlds: tlds.join(','), score: '0', hand: '1', limit: String(Math.min(limit, 25)) });
    const url = 'https://domainkicks.com/api/agent/search?' + params;
    if (!kicksCache.get(url)) {
      if (keywordPace.get('active')) {
        reportPartial('DomainKicks accepts one keyword request every five seconds');
        return [];
      }
      keywordPace.set('active', true);
    }
    return (await cachedKicks(url, 25)).filter(r => r.status === 'available').map(r => r.domain);
  },
  async resale(query, tlds, limit) {
    const names = candidates(query, tlds, limit);
    if (!names.length) return [];
    return (await kicksChecks(names)).filter(r => names.includes(r.domain) && r.status === 'aftermarket')
      .map(r => ({ domain: r.domain, kind: 'aftermarket', url: r.registration_url ?? undefined }));
  },
});
const keywordPace = new TtlCache<boolean>(5000, 1);

const iom = { id: 'domainiom', url: 'https://api.domainiom.com/mcp', tokenEnv: 'DOMAINIOM_MCP_TOKEN' };
const iomRow = z.object({
  domain, status: z.enum(['available', 'taken', 'premium', 'for_sale', 'unknown']),
  priceUsd: z.number().nonnegative().nullish(), renewUsd: z.number().nonnegative().nullish(), code: z.string().nullish(),
});
export const domainiom = defineProvider({
  id: iom.id, name: 'Domainiom', upstream: 'domainiom', credentials: [iom.tokenEnv], batchSize: 250,
  estimates: true, metered: true,
  notes: ['OAuth access token. Name generation consumes an AI run. Expired search requires account:read.'],
  async check(domains) {
    return callMcp({ ...iom, tool: 'bulk_check_availability' }, { domains }, data =>
      collection(data, iomRow, 250).map(r => result(r.domain,
        ['taken', 'for_sale'].includes(r.status) ? 'unavailable' : 'unknown', 'indexed',
        'Domainiom reports ' + r.status, r.priceUsd == null || !['premium', 'available'].includes(r.status) ? undefined : {
          currency: 'USD', registrationCost: r.priceUsd, renewalCost: r.renewUsd ?? undefined, exact: false,
          premium: r.status === 'premium', promotion: r.code ? 'Coupon required' : undefined,
        })));
  },
  async suggest(query, tlds, limit) {
    const description = z.string().min(3).max(500).parse(query);
    return callMcp({ ...iom, tool: 'generate_domain_names' }, { description, extensions: tlds.slice(0, 5) },
      data => namedCandidates(data, limit));
  },
  async resale(query, tlds, limit) {
    const filters = { q: z.string().max(60).parse(query), ...(tlds.length ? { exts: tlds } : {}),
      page: 1, pageSize: Math.max(10, limit) };
    return callMcp({ ...iom, tool: 'search_expired_domains' }, filters, data => {
      const rows = z.object({ items: z.array(z.object({ domain, status: z.enum([
        'unverified', 'redemption', 'pending_delete', 'expired', 'available', 'held',
      ]) })).max(100) }).parse(data).items;
      return rows.filter(r => ['redemption', 'pending_delete', 'expired'].includes(r.status))
        .map(r => ({ domain: r.domain, kind: r.status }));
    });
  },
});

export const domainium = defineProvider({
  id: 'domainium', name: 'Domainium', upstream: 'domainium', credentials: ['DOMAINIUM_API_KEY'],
  batchSize: 1, metered: true, rateLimits: [{ units: 'requests', limit: 10, windowMs: 60_000 }],
  async suggest(query, tlds, limit) {
    return callMcp({ id: 'domainium', tool: 'search_names', tokenEnv: 'DOMAINIUM_API_KEY',
      url: 'https://domainium.io/api/mcp' }, { query, tlds, count: Math.min(limit, 20) }, data => namedCandidates(data, limit));
  },
});
