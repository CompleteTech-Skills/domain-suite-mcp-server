// Several registry-listed MCP services publish their *same* operations over
// REST with versioned OpenAPI schemas. Keep just one path to each data set.
import { z } from 'zod';
import { normalizeDomain, splitDomain } from '../domain-utils.js';
import { json } from '../http.js';
import { defineProvider, money, result, type CheckResult, type SearchProvider } from './base.js';
import { bench, expert, math } from './mcp-more/prices.js';

function exactName(value: string) {
  try { return normalizeDomain(value); } catch { return undefined; }
}

const domRow = z.object({
  domain: z.string(), punycode: z.string().nullish(), is_subdomain: z.boolean().nullish(),
  status: z.enum(['taken', 'reserved', 'available', 'premium', 'unsupported', 'unknown', 'invalid', 'error']),
  source: z.string(), price_rub: z.number().int().positive().nullish(),
});

const domchecker = defineProvider({
  id: 'domchecker', name: 'DomChecker', upstream: 'domchecker', credentials: [],
  batchSize: 100, estimates: true,
  rateLimits: [
    { units: 'domains', limit: 120, windowMs: 60_000 },
    { units: 'domains', limit: 600, windowMs: 3_600_000 },
  ],
  notes: ['WHOIS, RDAP or DNS. Taken answers may be cached for 30 minutes.'],
  async check(domains) {
    const envelope = await json('https://domchecker.ru/api/v1/check.php', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ domains }),
    });
    if (envelope?.success !== true) throw new Error('Unsuccessful DomChecker response');
    return z.array(z.unknown()).parse(envelope.data).flatMap((entry): CheckResult[] => {
      const row = domRow.safeParse(entry).data;
      if (!row || row.is_subdomain ||
          (row.punycode != null && exactName(row.domain) !== exactName(row.punycode))) return [];
      const source = row.source === 'rdap' || row.source === 'whois' || row.source === 'dns' ? row.source : 'indexed';
      const status = row.status === 'taken' ? 'registered'
        : row.status === 'reserved' || row.status === 'unsupported' ? row.status
        : row.status === 'error' || row.status === 'invalid' ? 'failed' : 'unknown';
      return [result(row.punycode ?? row.domain, status, source,
        `DomChecker reports ${row.status}. Confirm prices and availability with a registrar.`,
        row.status === 'available' && row.price_rub ? {
          currency: 'RUB', exact: false, registrationCost: row.price_rub, note: 'Approximate yearly price.',
        } : undefined)];
    });
  },
});

const wanmiRow = z.object({
  domainAscii: z.string(), observedAt: z.string().datetime(),
  status: z.enum(['available', 'registered', 'restricted', 'premium', 'unsupported']),
  price: z.unknown(),
});

const wanmiPrice = z.object({
  provider: z.enum(['westdigital', 'dynadot', 'opensrs']).optional(), status: z.literal('priced'),
  priceClass: z.literal('standard'), currency: z.literal('CNY'), tld: z.string(),
  registrationPriceFen: z.number().int().safe().nonnegative(),
  renewalPriceFen: z.number().int().safe().nonnegative().optional(),
  minimumRegistrationYears: z.number().int().min(1).max(10), observedAt: z.string().datetime(),
});

const wanmi = defineProvider({
  id: 'wanmi', name: '云万米', upstream: 'wanmi', credentials: ['WANMI_API_KEY'], batchSize: 1,
  metered: true, estimates: true, minIntervalMs: 200,
  notes: ['Metered after daily free allowance. CNY estimates are display snapshots.'],
  async check([domain]) {
    const envelope = await json('https://api.wanmi.net/open/v1/domain-availability?' +
      new URLSearchParams({ domain }), {
      headers: { Authorization: 'Bearer ' + process.env.WANMI_API_KEY },
    });
    if (envelope?.state !== 'ready' || envelope.data?.mode !== 'full_domain' ||
        exactName(envelope.data.normalizedQueryAscii) !== domain)
      throw new Error('Unusable Wanmi response');
    const [row] = z.array(wanmiRow).length(1).parse(envelope.data.items);
    const p = wanmiPrice.safeParse(row.price).data;
    const status = row.status === 'premium' || row.status === 'available' ? 'unknown' : row.status;
    const check = result(row.domainAscii, status, 'registrar',
      `Wanmi reports ${row.status}. Provider cache applies.`,
      row.status === 'available' && p && p.tld === splitDomain(domain).tld ? {
        currency: p.currency, exact: false, registrationCost: p.registrationPriceFen / 100,
        renewalCost: p.renewalPriceFen === undefined ? undefined : p.renewalPriceFen / 100,
        minimumRegistrationYears: p.minimumRegistrationYears,
        note: `Standard Wanmi snapshot from ${p.observedAt}. Amounts converted from fen.`,
      } : undefined);
    return [{ ...check, upstream: p?.provider, checkedAt: row.observedAt }];
  },
});

const ewhoisData = async (path: string) => {
  const key = process.env.EWHOIS_API_KEY;
  const response = await json('https://api.ewhois.com/v1/' + path, {
    headers: key ? { 'X-API-Key': key } : {},
  });
  if (response?.ok !== true || !response.data) throw new Error('Invalid eWhois response');
  return response.data;
};

const marketRow = z.object({
  platform: z.enum(['sedo', 'gname', 'aliyun', 'godaddy']),
  type: z.enum(['buy_now', 'auction', 'make_offer']),
  price: z.unknown(), currency: z.enum(['USD', 'EUR', 'GBP', 'CNY']).nullish(),
  end_time: z.string().datetime({ offset: true }).nullish(),
});

const ewhois = defineProvider({
  id: 'ewhois', name: 'eWhois', upstream: 'ewhois', credentials: [], optional: ['EWHOIS_API_KEY'],
  batchSize: 1, maxRequests: 6,
  notes: ['Prefix discovery returns registered names. Supply an exact domain to search marketplace listings.'],
  async suggest(query, _tlds, limit) {
    const prefix = query.trim().toLowerCase().replace(/\s+/g, '');
    if (!/^[a-z0-9.-]{2,63}$/.test(prefix)) return [];
    const params = new URLSearchParams({ q: prefix, limit: String(Math.min(limit, 50)) });
    const data = await ewhoisData('domains/search?' + params);
    if (data.prefix !== prefix) throw new Error('Mismatched eWhois prefix');
    return z.array(z.string()).parse(data.domains).filter(name => name.toLowerCase().startsWith(prefix));
  },
  async check([domain]) {
    const data = await ewhoisData('whois/' + domain);
    if (typeof data.registered !== 'boolean' || typeof data.reserved !== 'boolean' ||
        (data.registered && data.reserved)) throw new Error('Invalid eWhois status');
    return [result(data.domain, data.registered ? 'registered' : data.reserved ? 'reserved' : 'unknown',
      'whois', 'eWhois cached WHOIS/RDAP lookup. Absence is inconclusive.')];
  },
  async resale(query, _tlds, limit) {
    const domain = exactName(query);
    if (!domain) return [];
    const data = await ewhoisData('marketplace/search?' + new URLSearchParams({ domain }));
    if (exactName(data.domain) !== domain || typeof data.for_sale !== 'boolean') throw new Error('Invalid sale result');
    if (!data.for_sale) return [];
    return z.array(marketRow).nonempty().parse(data.listings).slice(0, limit).map(row => ({
      domain, upstream: row.platform === 'aliyun' ? 'alibaba-cloud' : row.platform, kind: row.type,
      price: money(row.price), currency: row.currency ?? undefined, endsAt: row.end_time ?? undefined,
    }));
  },
});

const dc5 = defineProvider({
  id: 'dc5-whois', name: 'DC5 WHOIS', upstream: 'dc5-whois', credentials: [], batchSize: 1,
  bulk: false, explicitOnly: true, cacheMs: 60_000,
  rateLimits: [{ units: 'requests', limit: 60, windowMs: 60_000 }],
  notes: ['Single-name infrastructure research only. Respect upstream registration-data terms.'],
  async check([domain]) {
    const data = await json('https://whois.dc5.tech/api/v1/domain?' + new URLSearchParams({query: domain}));
    if (data?.type !== 'domain' || exactName(data.query) !== domain || !Array.isArray(data.sources))
      throw new Error('Invalid DC5 lookup');
    const timestamp = z.string().datetime({ offset: true });
    const sources = z.array(z.object({
      type: z.string(), status: z.string(), stale: z.boolean().optional(), cached_at: timestamp.nullish(),
    })).parse(data.sources);
    const registry = sources.filter(s => ['rdap', 'whois'].includes(s.type.toLowerCase()));
    const ok = registry.find(s => s.status === 'success' && !s.stale);
    const absent = registry.find(s => s.status === 'not_found' && !s.stale);
    const registered = ok && !absent && exactName(data.domain?.domain) === domain
      && typeof data.domain.registry_domain_id === 'string' && data.domain.registry_domain_id.length > 0;
    const source = ok ?? absent;
    const check = result(domain, registered ? 'registered' : source ? 'unknown' : 'failed',
      source?.type.toLowerCase() === 'rdap' ? 'rdap' : 'whois', 'DC5 registry lookup. Absence is inconclusive.');
    return [{ ...check, checkedAt: source?.cached_at ?? timestamp.parse(data.timestamp) }];
  },
});

const finder = defineProvider({
  id: 'findadomain', name: 'Findadomain.name', upstream: 'findadomain', credentials: [], batchSize: 1,
  suggestionCredit: () => 'https://findadomain.name/feeds/startup-names.json',
  notes: ['Category and name matches from the .com startup ideas feed. Credit Findadomain.name (CC BY 4.0).'],
  async suggest(query, tlds, limit) {
    if (!tlds.includes('com')) return [];
    const words = query.toLowerCase().split(/\s+/).filter(w => w.length >= 2);
    const data = await json('https://findadomain.name/feeds/startup-names.json');
    const categories = z.array(z.object({
      category: z.string(), names: z.array(z.object({name: z.string(), domain: z.string()})),
    })).parse(data?.categories);
    return categories.flatMap(group => group.names.filter(item => words.some(word =>
      (group.category + ' ' + item.name).toLowerCase().includes(word))).map(item => item.domain)).slice(0, limit);
  },
});

const tldix = defineProvider({
  id: 'tldix', name: 'TLDix', upstream: 'tldix', credentials: ['TLDIX_API_KEY'],
  metered: true, maxRequests: 1, batchSize: 1, explicitOnly: true, bulk: false,
  notes: ['Single-name registry observation with a TLDix API plan. No monitoring or webhooks.'],
  async check([domain]) {
    const response = await json('https://tldix.com/api/v1/domain/' + domain + '?refresh=true', {
      headers: { 'X-API-Key': process.env.TLDIX_API_KEY! },
    });
    const row = z.object({ success: z.literal(true), domain: z.string(), registered: z.boolean() }).parse(response);
    return [result(row.domain, row.registered ? 'registered' : 'unknown', 'whois',
      'Fresh WHOIS/RDAP lookup requested. A missing registration is inconclusive.')];
  },
});

export const providers: SearchProvider[] = [domchecker, bench, expert, math, wanmi, ewhois, dc5, finder, tldix];
