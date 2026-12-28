import { z } from 'zod';
import { normalizeDomain, splitDomain } from '../../domain-utils.js';
import { json, readText, reportPartial, request } from '../../http.js';
import { defineProvider, result, type CheckResult } from '../base.js';
import { callMcp } from './client.js';

const regfishReply = z.object({
  success: z.literal(true),
  response: z.object({
    domain: z.string(), available: z.boolean(), premium_class: z.string().nullish(),
    status: z.enum(['available', 'registered', 'redemption_period', 'pending_delete', 'reserved', 'invalid']),
  }),
});
export const regfish = defineProvider({
  id: 'regfish', name: 'regfish', upstream: 'regfish', credentials: ['REGFISH_API_KEY'], batchSize: 1,
  rateLimits: [{ units: 'requests', limit: 60, windowMs: 60_000 }],
  notes: ['Key limit 60 per minute. Account limit 120 per minute across API and OAuth clients.'],
  async check([domain]) {
    const { response } = regfishReply.parse(await json('https://api.regfish.com/domains/availability/' + domain,
      { headers: { 'x-api-key': process.env.REGFISH_API_KEY! } }));
    const { available, status } = response;
    if (available !== (status === 'available')) throw new Error('Conflicting registry fields');
    const state = available ? response.premium_class ? 'premium' : 'available' :
      status === 'reserved' ? 'reserved' : status === 'invalid' ? 'unsupported' : 'registered';
    return [result(response.domain, state, 'registry', 'regfish registry response: ' + status)];
  },
});

const finder = { id: 'findadomain-dev', url: 'https://api.findadomain.dev/mcp', tool: 'check_domain' };
const lookup = z.object({
  domain: z.string(), source: z.string(), status: z.enum(['available', 'registered', 'taken', 'unknown']),
  checkedAt: z.string().datetime({ offset: true }).optional(),
});
export const findADomain = defineProvider({
  id: finder.id, name: 'Find a Domain (.dev)', upstream: finder.id, credentials: [], batchSize: 1,
  explicitOnly: true, bulk: false,
  notes: ['DNS, RDAP and WHOIS are indirect. No reservation or price check.'],
  async check([domain]) {
    return callMcp(finder, { domain }, raw => {
      const row = lookup.parse(raw);
      const source = row.source.toLowerCase();
      const evidence = source === 'rdap' || source === 'whois' || source === 'dns' ? source : 'indexed';
      return [{
        ...result(row.domain, row.status === 'registered' || row.status === 'taken' ? 'registered' : 'unknown',
          evidence, 'Public registry or DNS indication. Verify at a registrar.'),
        checkedAt: row.checkedAt,
      }];
    });
  },
});

const paymentScreen = z.object({ data: z.object({
  available: z.array(z.string()).max(20),
  likely_available: z.array(z.string()).max(20),
  results: z.array(z.object({ domain: z.string(), status: z.string() })).max(20),
}) });
async function screen(name: string, tlds: string[]) {
  const query = new URLSearchParams({ name, tlds: tlds.join(',') });
  const response = await json('https://aipaygen.com/v1/domain_available?' + query, {
    headers: { Authorization: 'Bearer ' + process.env.AIPAYGEN_API_KEY },
  });
  return paymentScreen.parse(response).data;
}

export const aiPayGen = defineProvider({
  id: 'aipaygen', name: 'AIPayGen', upstream: 'aipaygen', credentials: ['AIPAYGEN_API_KEY'],
  batchSize: 20, metered: true, maxRequests: 4, bulk: false, concurrency: 1,
  notes: ['Paid calls. One call per distinct label across up to 20 extensions. Four calls per tool maximum.'],
  async check(domains) {
    const groups = new Map<string, string[]>();
    for (const domain of domains) {
      const { sld, tld } = splitDomain(domain);
      if (tld.length <= 24) groups.set(sld, [...groups.get(sld) ?? [], tld]);
    }
    const results: CheckResult[] = [];
    for (const [name, tlds] of groups) {
      try {
        const data = await screen(name, tlds);
        for (const row of data.results) {
          const domain = normalizeDomain(row.domain);
          if (!tlds.some(tld => name + '.' + tld === domain)) continue;
          results.push(result(domain, ['taken', 'registered'].includes(row.status) ? 'registered' : 'unknown',
            'indexed', 'RDAP or DNS screening cached for up to one hour.'));
        }
      } catch (error) {
        if (!results.length) throw error;
        reportPartial('Further paid domain screens unavailable.');
        break;
      }
    }
    return results;
  },
  async suggest(query, tlds, limit) {
    const name = splitDomain(query.replace(/\s+/g, '') + '.com').sld;
    const selected = tlds.filter(tld => tld.length <= 24).slice(0, Math.min(limit, 20));
    if (!selected.length) return [];
    const data = await screen(name, selected);
    return [...data.available, ...data.likely_available].slice(0, limit);
  },
});

const indo = 'https://api.indo.domains';
const key = 'INDO_DOMAINS_API_KEY';
const extensions = new Set(['my.id', 'web.id', 'biz.id']);
const idr = z.number().int().nonnegative().safe();
const hit = z.object({
  domain: z.string(), available: z.boolean().nullable(), unsupported: z.boolean().optional(),
  price_idr: idr.nullish(), renew_idr: idr.nullish(), premium: z.boolean().optional(),
  harga_tersedia: z.boolean().optional(), minimal_huruf: z.number().int().optional(),
});
const response = z.object({ results: z.array(z.unknown()).max(60) });
const batch = response.extend({ async: z.literal(false), belum_dibuka: z.array(z.string()).optional() });
const catalog = z.object({ pricing: z.array(z.object({
  tld: z.string(), register_idr: idr, renew_idr: idr.optional(), transfer_idr: idr.optional(),
  harga_normal_idr: idr.optional(), promo: z.object({}).nullish(),
})) });
function headers(): Record<string, string> {
  const token = process.env[key]?.trim();
  return token ? { Authorization: 'Bearer ' + token } : {};
}
async function search(q: string, tlds: string[]) {
  const params = new URLSearchParams({ q, tlds: tlds.join(',') });
  const res = await request(indo + '/domains/search?' + params, { headers: headers() }, [403]);
  const value = JSON.parse(await readText(res));
  if (res.status === 403) {
    z.object({ error: z.literal('nama_dilindungi') }).parse(value);
    return null;
  }
  return response.parse(value).results;
}
function unsupported(domain: string) {
  return result(domain, 'unsupported', 'registrar', 'Extension unavailable during pre-release.');
}
function parsePrice(value: unknown): CheckResult[] {
  const parsed = hit.safeParse(value);
  if (!parsed.success) return [];
  const row = parsed.data;
  if (row.unsupported) return [unsupported(row.domain)];
  if (row.harga_tersedia === false || row.minimal_huruf) {
    return [result(row.domain, 'restricted', 'registrar', 'No current offer for this name or length.')];
  }
  const state = row.available === false ? 'unavailable' : row.available ? row.premium ? 'premium' : 'available' : 'unknown';
  return [result(row.domain, state, 'registrar', 'Registrar response. Registry freshness unspecified.',
    row.available && row.price_idr != null ? {
      currency: 'IDR', minimumRegistrationYears: 1, premium: row.premium,
      registrationCost: row.price_idr, renewalCost: row.renew_idr ?? undefined,
    } : undefined)];
}

export const indoDomains = defineProvider({
  id: 'indo-domains', name: 'indo.domains', upstream: 'indo-domains', credentials: [],
  optional: [key], bulkCredentials: [key], batchSize: 60, quotes: true, concurrency: 1,
  rateLimits: [{ units: 'requests', limit: 120, windowMs: 60_000 }],
  notes: ['Pre-release .my.id, .web.id and .biz.id. Key unlocks synchronous bulk checks and account pricing.'],
  async check(domains) {
    const open = domains.filter(d => extensions.has(splitDomain(d).tld));
    const records = domains.filter(d => !open.includes(d)).map(unsupported);
    if (open.length > 1 && process.env[key]?.trim()) {
      const data = batch.parse(await json(indo + '/bulk/check', {
        method: 'POST', headers: { ...headers(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ domains: open }),
      }));
      return [...records, ...data.results.flatMap(parsePrice), ...(data.belum_dibuka ?? []).map(unsupported)];
    }
    for (const domain of open) {
      try {
        const rows = await search(domain, [splitDomain(domain).tld]);
        if (!rows) records.push(result(domain, 'restricted', 'registrar', 'Protected name.'));
        else records.push(...rows.flatMap(parsePrice).filter(row => row.domain.toLowerCase() === domain));
      } catch (error) {
        if (!records.length) throw error;
        reportPartial('Additional public checks unavailable.');
        break;
      }
    }
    return records;
  },
  async suggest(query, tlds, limit) {
    const selected = tlds.filter(tld => extensions.has(tld));
    if (!selected.length) return [];
    const name = splitDomain(query.replace(/\s+/g, '') + '.' + selected[0]).sld;
    const rows = await search(name, selected);
    return (rows ?? []).flatMap(parsePrice).filter(row => ['available', 'premium'].includes(row.status))
      .map(row => row.domain).slice(0, limit);
  },
  async estimate(tld) {
    if (!extensions.has(tld)) return null;
    const data = catalog.parse(await json(indo + '/domains/pricing', { headers: headers() }));
    const row = data.pricing.find(p => p.tld === tld);
    return row ? {
      currency: 'IDR', registrationCost: row.register_idr, renewalCost: row.renew_idr,
      transferCost: row.transfer_idr, minimumRegistrationYears: 1,
      promotion: row.harga_normal_idr ? 'Deposit tier pricing' : row.promo ? 'Promotional tariff' : undefined,
    } : null;
  },
});
