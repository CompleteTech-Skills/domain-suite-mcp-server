import { z } from 'zod';
import { generateBaseNames, normalizeDomain, splitDomain } from '../domain-utils.js';
import { json, reportPartial } from '../http.js';
import { defineProvider, money, result, type CheckResult, type SearchProvider } from './base.js';

const base = 'https://v2.xxapi.cn/api/';
const whoisRow = z.object({
  'Domain Name': z.string(),
  data: z.object({
    domain_name: z.string(),
    registration_time: z.string(),
    expiration_time: z.string(),
  }),
});

// Ignore raw text and contacts. The two example records expose both display
// fields and a normalized object, so require that both identify the query.
async function lookup(domain: string, realtime: boolean): Promise<CheckResult[]> {
  const path = realtime ? 'realtimewhois' : 'whois';
  const reply = await json(base + path + '?' + new URLSearchParams({ domain }),
    realtime ? { headers: { Authorization: 'Bearer ' + process.env.XXAPI_KEY! } } : {});
  if (reply?.code !== 200) throw new Error('WHOIS service rejected request');
  if (reply.data === null) return [result(domain, 'unknown', 'whois', 'Empty WHOIS result')];
  const row = whoisRow.parse(reply.data);
  if (normalizeDomain(row['Domain Name']) !== domain || normalizeDomain(row.data.domain_name) !== domain) {
    throw new Error('WHOIS record mismatch');
  }
  const registered = Date.parse(row.data.registration_time);
  const expires = Date.parse(row.data.expiration_time);
  if (!(registered <= Date.now() && expires > Date.now())) {
    return [result(domain, 'unknown', 'whois', 'WHOIS registration period uncertain')];
  }
  return [realtime ? result(domain, 'registered', 'whois', 'Uncached WHOIS record with an active registration period')
    : result(domain, 'registered', 'indexed', 'WHOIS record cached upstream for up to three days')];
}

const offer = z.object({
  registrar: z.string().regex(/^[a-z0-9._-]{1,64}$/i),
  currency: z.string().regex(/^[a-z]{3}$/i),
  domain: z.string(),
  new: z.unknown(), renew: z.unknown(), transfer: z.unknown(),
  updatedtime: z.string().regex(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/).optional(),
});

const xxapi = defineProvider({
  id: 'xxapi', name: 'XiaoXiao API', upstream: 'xxapi',
  credentials: [], batchSize: 1, bulk: false, explicitOnly: true,
  rateLimits: [{ units: 'requests', limit: 50, windowMs: 1000 }],
  notes: ['Requires authorized use under provider terms. No data harvesting or resale.',
    'WHOIS results can be three days old. Catalog amounts have no stated term.'],
  check: ([domain]) => lookup(domain, false),
  async estimate(tld) {
    const params = new URLSearchParams({ domain: tld, order: 'new' });
    const reply = await json(base + 'getDomainRegistrarList?' + params);
    if (reply?.code !== 200 || !Array.isArray(reply.data)) throw new Error('Invalid XXAPI catalog');
    return (reply.data as unknown[]).slice(0, 100).flatMap(entry => {
      const row = offer.safeParse(entry);
      if (!row.success || (row.data.domain && row.data.domain.toLowerCase().replace(/^\./, '') !== tld) ||
          money(row.data.new) === undefined) {
        reportPartial('Invalid registrar pricing row');
        return [];
      }
      const item = row.data;
      const stamp = item.updatedtime ? ' Source update ' + item.updatedtime + ' (zone unspecified).' : '';
      return [{
        seller: item.registrar, currency: item.currency,
        reportedAmount: money(item.new), renewalTermCost: money(item.renew), transferCost: money(item.transfer),
        note: 'Catalog registration and renewal amounts. Term and fees unknown.' + stamp,
      }];
    });
  },
});

const realtime = defineProvider({
  id: 'xxapi-realtime', name: 'XiaoXiao API uncached WHOIS', upstream: 'xxapi',
  credentials: ['XXAPI_KEY'], batchSize: 1, bulk: false, explicitOnly: true, metered: true,
  rateLimits: [{ units: 'requests', limit: 100, windowMs: 1000 }],
  notes: ['Paid and authorized exact WHOIS lookups only. No data harvesting or resale.'],
  check: ([domain]) => lookup(domain, true),
});

const siteHostRow = z.object({ domain: z.string(), available: z.boolean() });

async function siteHostGet(action: 'domain_available' | 'domain_tlds_available' | 'get_domain_price',
  domain: string, extra: Record<string, string> = {}): Promise<unknown> {
  const params = new URLSearchParams({ apikey: process.env.SITEHOST_API_KEY!, domain, ...extra });
  const data = await json('https://api.sitehost.nz/1.5/srs/' + action + '.json?' + params);
  if (data?.status !== true) throw new Error('SiteHost request failed');
  return data.return;
}

async function siteHostBatch(domain: string, tlds: string[], suggest: boolean) {
  const client = process.env.SITEHOST_CLIENT_ID?.trim() ?? '';
  if (!/^[1-9]\d*$/.test(client)) throw new Error('Invalid SiteHost client ID');
  const extra: Record<string, string> = { client_id: client, suggest: suggest ? '1' : '0' };
  tlds.forEach((tld, i) => { extra['additional_tlds[' + i + ']'] = tld; });
  const data = siteHostRow.extend({ other: z.array(z.unknown()).optional() })
    .parse(await siteHostGet('domain_tlds_available', domain, extra));
  if (normalizeDomain(data.domain) !== domain) throw new Error('SiteHost domain mismatch');
  return [data, ...(data.other ?? []).flatMap(raw => {
    const other = siteHostRow.safeParse(raw);
    return other.success ? [other.data] : [];
  })];
}

const sitehost = defineProvider({
  id: 'sitehost', name: 'SiteHost NZ', upstream: 'sitehost', credentials: ['SITEHOST_API_KEY'],
  optional: ['SITEHOST_CLIENT_ID'], suggestCredentials: ['SITEHOST_CLIENT_ID'],
  quotes: true, batchSize: 5, bulk: false, concurrency: 1, metered: true,
  notes: ['Add SITEHOST_CLIENT_ID for multi-extension checks, suggestions and 12-month price queries.',
    'Key sent in HTTPS query per SiteHost. Suppress URL logs. Registry source and price currency unspecified.'],
  async check(domains) {
    const client = process.env.SITEHOST_CLIENT_ID?.trim();
    const groups = new Map<string, string[]>();
    for (const name of domains) {
      const label = client ? splitDomain(name).sld : name;
      groups.set(label, [...(groups.get(label) ?? []), name]);
    }
    const results: CheckResult[] = [];
    for (const [domain, ...others] of groups.values()) {
      try {
        const rows = client
          ? await siteHostBatch(domain, others.map(name => splitDomain(name).tld), false)
          : [{ domain, available: z.boolean().parse(await siteHostGet('domain_available', domain)) }];
        for (const row of rows) {
          let name: string;
          try { name = normalizeDomain(row.domain); } catch { continue; }
          if (name !== domain && !others.includes(name)) continue;
          const check = result(name, row.available ? 'available' : 'unavailable', 'registrar', 'SiteHost SRS registration check');
          results.push(check);
          if (!client || !row.available) continue;
          try {
            const price = z.object({ total_price: z.union([z.string(), z.number()]) })
              .parse(await siteHostGet('get_domain_price', name, { client_id: client, term: '12' }));
            const total = money(price.total_price);
            if (total === undefined) throw new Error();
            check.quote = { currency: 'UNKNOWN', registrationCost: total, totalInitialCost: total,
              note: 'Requested 12 months. Currency, minimum term and fees unspecified.' };
          } catch { reportPartial('SiteHost price unavailable'); }
        }
      } catch (error) {
        if (groups.size === 1) throw error;
        reportPartial('SiteHost check failed');
      }
    }
    return results;
  },
  async suggest(query, tlds, limit) {
    const [label] = generateBaseNames(query, 1);
    if (!label || !tlds.length) return [];
    const domain = normalizeDomain(label + '.' + tlds[0]);
    const rows = await siteHostBatch(domain, tlds.slice(1, 5), true);
    return rows.filter(row => row.available).map(row => row.domain).slice(0, limit);
  },
});

export const providers: SearchProvider[] = [xxapi, realtime, sitehost];
