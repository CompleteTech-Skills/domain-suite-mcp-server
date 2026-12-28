import { afnic } from './market-more/afnic.js';
import { z } from 'zod';
import { normalizeDomain, splitDomain } from '../domain-utils.js';
import { json, readText, request } from '../http.js';
import { defineProvider, money, result, type SearchProvider } from './base.js';
import { callMcp } from './mcp/client.js';
import { dropRadar, eeDomains, marketFiles, namester, pendingDelete } from './market-more/inventory.js';

const ex2Note = 'For your Ex2 services only. No speculative probing or mass registration.';
const ex2Public = 'https://www.ex2.com/api/v1/domains/';
const currency = z.enum(['USD', 'EUR', 'CAD']);
const amount = z.number().finite().nonnegative().nullable();
const prices = z.object({ tld: z.string(), register: amount, transfer: amount, renew: amount });
const terms = z.object({ currency, period_years: z.literal(1) });

function estimate(row: z.infer<typeof prices>, unit: string) {
  return {
    exact: false, currency: unit, minimumRegistrationYears: 1,
    registrationCost: money(row.register), renewalCost: money(row.renew), transferCost: money(row.transfer),
    note: 'One-year extension prices excluding taxes. Premium and reserved names can differ.',
  };
}

const ex2 = defineProvider({
  id: 'ex2', name: 'Ex2 catalogue', upstream: 'ex2', credentials: [], explicitOnly: true, independentCatalog: true,
  batchSize: 1, bulk: false, notes: [ex2Note], estimates: true,
  rateLimits: [{ units: 'requests', limit: 30, windowMs: 600_000 }],
  async check([domain]) {
    const url = new URL(ex2Public + 'availability');
    url.search = new URLSearchParams({ domain, currency: 'CAD' }).toString();
    const response = await request(url, {}, [400]);
    const data = JSON.parse(await readText(response));
    if (response.status === 400 && data?.code === 'unsupported_tld') {
      return [result(domain, 'unsupported', 'registrar', 'Extension unavailable at Ex2.')];
    }
    if (!response.ok) throw new Error('Invalid Ex2 request');
    const row = prices.merge(terms).extend({ domain: z.string(), available: z.boolean() }).parse(data);
    if (row.tld.replace(/^\./, '').toLowerCase() !== splitDomain(domain).tld) return [];
    return [result(row.domain, row.available ? 'unknown' : 'unavailable', 'whois',
      row.available ? 'WHOIS suggests a free name. Ex2 can reuse the result for five minutes.'
        : 'Ex2 WHOIS indicates the name is taken. Results may be five minutes old.',
      estimate(row, row.currency))];
  },
  async estimate(tld) {
    const url = new URL(ex2Public + 'pricing');
    url.search = new URLSearchParams({ tld, currency: 'CAD' }).toString();
    const data = terms.extend({ domains: prices.array() }).parse(await json(url));
    const row = data.domains.find(item => item.tld.toLowerCase() === '.' + tld);
    return row && row.register !== null ? estimate(row, data.currency) : null;
  },
});

const ex2Account = defineProvider({
  id: 'ex2-account', name: 'Ex2 customer quote', upstream: 'ex2', credentials: ['EX2_API_TOKEN'],
  batchSize: 1, quotes: true, explicitOnly: true, bulk: false, notes: [ex2Note],
  rateLimits: [{ units: 'requests', limit: 30, windowMs: 600_000 }],
  async check([domain]) {
    // GET is a quotation. POST on this very same path would be an order.
    const url = new URL('https://api.ex2.com/api/v1/account/orders/domain');
    url.search = new URLSearchParams({ domain, type: 'register', years: '1' }).toString();
    const row = z.object({
      domain: z.string(), type: z.literal('register'), years: z.literal(1), available: z.boolean(),
      registrant: z.object({ eligible: z.boolean() }),
      price: z.object({ amount: z.number().finite().nonnegative(), currency: z.string().nullable() }),
    }).parse(await json(url, { method: 'GET', headers: { Authorization: 'Bearer ' + process.env.EX2_API_TOKEN } }));
    if (!row.registrant.eligible) return [result(row.domain, 'restricted', 'registrar', 'Ex2 registrant rule not met.')];
    if (!row.available) return [result(row.domain, 'unavailable', 'registrar', 'Not offered for registration by Ex2.')];
    return [result(row.domain, 'available', 'registrar', 'Account quote, registry source unconfirmed.', {
      registrationCost: row.price.amount, minimumRegistrationYears: row.years,
      currency: row.price.currency ?? 'UNKNOWN', note: 'Ex2 account quote for one year, excluding taxes.',
    })];
  },
});

const pin = { id: 'onymu', url: 'https://onymu.com/api/v1/mcp', tokenEnv: 'ONYMU_API_KEY' };
const label = z.string().max(63).regex(/^[a-z0-9-]+$/i);
const extensions = z.array(z.string().max(253)).max(5000);
const onymu = defineProvider({
  id: pin.id, name: 'Onymu', upstream: 'onymu', credentials: [pin.tokenEnv], batchSize: 25, requestsPerBatch: 8,
  rateLimits: [{ units: 'requests', limit: 60, windowMs: 60_000 },
    { units: 'requests', limit: 600, windowMs: 3_600_000 }],
  async check(domains) {
    // 25 exact inputs imply at most 25 x 25 combinations. Discard
    // cross-products the caller did not request, and all affiliate links.
    const parts = domains.map(splitDomain);
    const names = [...new Set(parts.map(p => p.sld))];
    const tlds = [...new Set(parts.map(p => p.tld))];
    return callMcp({ ...pin, tool: 'search_domains' }, { names, tlds }, value => {
      const { results } = z.object({ results: z.array(z.object({
        name: label, available: extensions, taken: extensions,
      })).max(25) }).parse(value);
      return results.flatMap(row => [...row.available, ...row.taken].flatMap(tld => {
        const name = (row.name + '.' + tld).toLowerCase();
        if (!domains.includes(name)) return [];
        return [result(name, row.taken.includes(tld) ? 'unavailable' : 'unknown', 'indexed',
          row.taken.includes(tld) ? 'Present in daily Onymu data.' : 'Absent from daily Onymu data.')];
      }));
    });
  },
  async suggest(query, tlds, limit) {
    const keyword = query.replace(/[^a-z0-9]/gi, '');
    if (!keyword) return [];
    return callMcp({ ...pin, tool: 'generate_domains' }, { keyword, tlds, count: Math.min(25, limit) }, value => {
      const data = z.object({ candidates: z.array(z.object({ domain: label, available: extensions })).max(25) }).parse(value);
      return data.candidates.flatMap(row => row.available.filter(tld => tlds.includes(tld))
        .map(tld => row.domain + '.' + tld)).slice(0, limit);
    });
  },
});

const zones = new Set(['com', 'net', 'io', 'ai', 'co', 'app', 'dev', 'co.uk', 'uk', 'de']);
const zoneStatus = z.record(z.enum(['free', 'taken', 'unknown']));
const primonymPayload = z.object({ results: z.record(z.object({
  domains: zoneStatus, checked_at: z.string().datetime({ offset: true }),
  close: z.object({ label, domains: zoneStatus }).optional(),
})) });

async function lookup(names: string[], tlds: string[]) {
  const params = new URLSearchParams({ names: names.join(','), tlds: tlds.join(',') });
  return primonymPayload.parse(await json('https://primonym.com/api/check?' + params)).results;
}

const primonym = defineProvider({
  id: 'primonym', name: 'Primonym', upstream: 'primonym', credentials: [], batchSize: 20, requestsPerDomain: 1,
  cacheMs: 60_000, notes: ['Up to 12 hours old. Checks may strip hyphens. Such mismatches are omitted.'],
  rateLimits: [{ units: 'domains', limit: 200, windowMs: 60_000 },
    { units: 'requests', limit: 30, windowMs: 600_000 }, { units: 'requests', limit: 300, windowMs: 86_400_000 }],
  async check(domains) {
    // One call per requested suffix. No synthetic cross-products count against the quota.
    const grouped = new Map<string, string[]>();
    for (const domain of domains) {
      const { tld, sld } = splitDomain(domain);
      const names = grouped.get(tld) ?? [];
      names.push(sld);
      grouped.set(tld, names);
    }
    const rows = [];
    for (const [tld, names] of grouped) {
      if (!zones.has(tld)) {
        rows.push(...names.map(name => result(name + '.' + tld, 'unsupported', 'indexed', 'Outside Primonym coverage.')));
        continue;
      }
      const results = await lookup(names, [tld]);
      for (const [name, row] of Object.entries(results)) {
        const status = row.domains[tld];
        if (!status || !names.includes(name.toLowerCase())) continue;
        rows.push({ ...result(name + '.' + tld, status === 'taken' ? 'unavailable' : 'unknown', 'indexed',
          'Primonym registry snapshot (up to 12 hours old): ' + status + '.'), checkedAt: row.checked_at });
      }
    }
    return rows;
  },
  async suggest(query, tlds, limit) {
    const wanted = tlds.filter(tld => zones.has(tld)).slice(0, 4);
    const name = query.toLowerCase().trim().replace(/\s+/g, '-');
    if (!wanted.length || !/^[a-z0-9-]{1,63}$/.test(name)) return [];
    const rows = await lookup([name], wanted);
    const alternative = rows[name.replaceAll('-', '')]?.close;
    if (!alternative) return [];
    return wanted.filter(tld => alternative.domains[tld] === 'free')
      .map(tld => normalizeDomain(alternative.label + '.' + tld)).slice(0, limit);
  },
});

export const providers: SearchProvider[] = [afnic, ex2, ex2Account, onymu, primonym, dropRadar, eeDomains, namester, pendingDelete, ...marketFiles];
