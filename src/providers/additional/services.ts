import { z } from 'zod';
import { TtlCache } from '../../cache.js';
import { expandDomains, normalizeDomain, splitDomain } from '../../domain-utils.js';
import { json, text } from '../../http.js';
import { defineProvider, result, type CheckResult, type SearchProvider } from '../base.js';

function post(body: object, headers: Record<string, string> = {}): RequestInit {
  return { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) };
}
const nymwellUrl = 'https://nymwell.com/api/v1/domains/';
const nymwellAuth = (): Record<string, string> => process.env.NYMWELL_KEY ? { 'X-Nymwell-Key': process.env.NYMWELL_KEY } : {};
const minor = z.number().int().safe().nonnegative().nullish().transform(n => n == null ? undefined : n / 100);
const years = z.number().int().positive().max(10);
const nymwellRow = z.object({
  domain: z.string(), available: z.boolean(), tier: z.enum(['premium', 'standard']).nullish(),
  reason: z.string().nullish(), price_minor: minor, renewal_minor: minor, years: years.nullish(),
});
const nymwellPrices = z.object({
  currency: z.literal('USD'), endings: z.array(z.object({
    tld: z.string(), registration_minor: minor, renewal_minor: minor, transfer_minor: minor,
    min_years: years,
  })),
});
const catalog = new TtlCache<z.infer<typeof nymwellPrices>>(60 * 60_000);

const nymwell = defineProvider({
  id: 'nymwell', name: 'Nymwell', upstream: 'namecom',
  credentials: [], optional: ['NYMWELL_KEY'], batchSize: 20, bulk: false, quotes: true,
  rateLimits: [{ units: 'requests', limit: 30, windowMs: 60_000 }],
  notes: ['Name.com reseller. For wider DNS and RDAP screening, use nymwell-lookup.'],
  async suggest(query, tlds, limit) {
    const params = new URLSearchParams({ q: query.slice(0, 63), tlds: tlds.join(',') });
    const data = await json(nymwellUrl + 'suggest?' + params, { headers: nymwellAuth() });
    const rows = z.array(z.object({ domain: z.string() })).parse(data?.suggestions ?? data?.results);
    return rows.map(s => s.domain).slice(0, limit);
  },
  async check(domains) {
    const params = new URLSearchParams({ domains: domains.join(',') });
    const data = z.object({
      source: z.string(), currency: z.literal('USD'), results: z.array(z.unknown()).max(20),
    }).parse(await json(nymwellUrl + 'search?' + params, { headers: nymwellAuth() }));
    if (data.source !== 'namecom:live') throw new Error('Missing live source');
    return data.results.flatMap(raw => {
      const parsed = nymwellRow.safeParse(raw);
      if (!parsed.success) return [];
      const row = parsed.data;
      if (!row.available) {
        const status = row.reason === 'domain_unavailable' ? 'unavailable' :
          row.reason === 'extension_not_supported' ? 'unsupported' :
          row.reason === 'extension_disallows_registration' ? 'restricted' : 'unknown';
        return [result(row.domain, status, 'registry', 'Name.com registrar response via Nymwell.')];
      }
      if (row.reason) return [result(row.domain, 'failed', 'registry', 'Inconsistent registrar response.')];
      const annual = row.years === 1;
      return [result(row.domain, row.tier === 'premium' ? 'premium' : 'available', 'registry',
        'Live Name.com registrar response via Nymwell.', row.price_minor == null ? undefined : {
          currency: data.currency, premium: row.tier ? row.tier === 'premium' : undefined,
          minimumRegistrationYears: row.years ?? undefined, totalInitialCost: row.price_minor,
          registrationCost: annual ? row.price_minor : undefined, renewalTermCost: row.renewal_minor,
          renewalCost: annual ? row.renewal_minor : undefined,
        })];
    });
  },
  async estimate(tld) {
    const prices = await catalog.getOrLoad('tlds', async () => nymwellPrices.parse(await json('https://nymwell.com/tlds.json')));
    const row = prices.endings.find(r => r.tld === tld);
    if (!row) return null;
    return { currency: prices.currency, minimumRegistrationYears: row.min_years,
      registrationCost: row.min_years === 1 ? row.registration_minor : undefined,
      renewalCost: row.min_years === 1 ? row.renewal_minor : undefined,
      totalInitialCost: row.registration_minor, renewalTermCost: row.renewal_minor, transferCost: row.transfer_minor };
  },
});

const lookupRow = z.object({
  domain: z.string(), taken: z.boolean().nullish(), status: z.string().nullish(),
  registrar: z.string().nullish(), list_price_minor: minor, list_years: years.nullish(),
});
const lookup = defineProvider({
  id: 'nymwell-lookup', name: 'Nymwell DNS and RDAP screening', upstream: 'iana-rdap',
  credentials: [], optional: ['NYMWELL_KEY'], batchSize: 300, estimates: true,
  rateLimits: [{ units: 'domains', limit: 300, windowMs: 60_000 }],
  notes: ['Wide screening only. The keyless per-minute limit is lower than the 500-name protocol maximum.'],
  async check(domains) {
    const stream = await text(nymwellUrl + 'lookup', post({ domains },
      { ...nymwellAuth(), Accept: 'application/x-ndjson' }));
    const rows: CheckResult[] = [];
    for (const line of stream.split('\n')) {
      if (!line.trim()) continue;
      const raw = JSON.parse(line);
      if (raw.done) break; // Pending names remain omissions in the shared matcher.
      const parsed = lookupRow.safeParse(raw);
      if (!parsed.success) continue;
      const item = parsed.data;
      if (item.taken && item.registrar) {
        rows.push(result(item.domain, 'registered', 'rdap', 'Registry record with registrar via Nymwell.'));
      } else {
        rows.push(result(item.domain, 'unknown', 'dns', 'Nymwell DNS/RDAP screening is inconclusive.',
          item.list_price_minor == null ? undefined : {
            exact: false, currency: 'USD', minimumRegistrationYears: item.list_years ?? undefined,
            registrationCost: item.list_years === 1 ? item.list_price_minor : undefined,
            totalInitialCost: item.list_price_minor,
          }));
      }
    }
    return rows;
  },
});

function daemonHeaders(): Record<string, string> {
  return process.env.NAMEDAEMON_API_KEY ? { 'X-ND-API-Key': process.env.NAMEDAEMON_API_KEY } : {};
}
const daemonUrl = 'https://namedaemon.com/wp-json/nd/v1/';
const daemon = defineProvider({
  id: 'namedaemon', name: 'NameDaemon', upstream: 'namedaemon', batchSize: 10,
  credentials: [], optional: ['NAMEDAEMON_API_KEY'], bulk: false, explicitOnly: true,
  rateLimits: [{ units: 'requests', limit: 10, windowMs: 60_000 }],
  notes: ['No bulk scans on the free API. A missing zone entry is inconclusive.'],
  async suggest(query, tlds, limit) {
    const keyword = query.match(/[a-z]{3,14}/i)?.[0];
    if (!tlds.includes('com') || !keyword) return [];
    const params = new URLSearchParams({ q: keyword, limit: String(limit) });
    const data = await json(daemonUrl + 'ideas?' + params, { headers: daemonHeaders() });
    return z.array(z.object({ domain: z.string() })).parse(data?.ideas).map(i => i.domain + '.com');
  },
  async check(domains) {
    const records: CheckResult[] = [];
    const com = domains.filter(name => splitDomain(name).tld === 'com');
    if (com.length) {
      const labels = com.map(d => splitDomain(d).sld);
      const data = await json(daemonUrl + 'check', post({ domains: labels, verify: labels.length }, daemonHeaders()));
      records.push(...daemonResults(data, true));
    }
    for (const [label, suffixes] of groupLabels(domains.filter(d => !com.includes(d)))) {
      const params = new URLSearchParams({ label, tlds: suffixes.join(',') });
      const data = await json(daemonUrl + 'tld-check?' + params, { headers: daemonHeaders() });
      records.push(...daemonResults(data, false));
    }
    return records;
  },
});

function daemonResults(data: unknown, com: boolean) {
  const rows = z.object({ results: z.array(z.object({ domain: z.string(),
    status: z.enum(['taken', 'available', 'dropping', 'unverified', 'unknown']) })) }).parse(data);
  return rows.results.map(({ domain, status }) => result(com && !domain.includes('.') ? domain + '.com' : domain,
    status === 'taken' || status === 'dropping' ? 'unavailable' : 'unknown',
    'indexed', 'NameDaemon screening status ' + status + '. Verify with a registrar.'));
}

function groupLabels(domains: string[]) {
  const groups = new Map<string, string[]>();
  for (const name of domains) {
    const { sld, tld } = splitDomain(name);
    const suffixes = groups.get(sld) ?? [];
    suffixes.push(tld);
    groups.set(sld, suffixes);
  }
  return groups;
}

const sniperTlds = new Set(('com net org io ai app dev tech cloud software tools page network systems wiki codes ' +
  'co pro biz company agency group team ventures capital global solutions services finance consulting marketing ' +
  'studio online site digital fun design live media art blog space video news photo store shop market style fashion ' +
  'boutique deals sale gg social club games community chat xyz me tv info cc link one website bio life vip').split(' '));

async function sniper(path: 'check/domains' | 'generate' | 'alternatives', body: object) {
  const data = await json('https://namesniper.pro/api/v1/' + path, post(body, {
    Authorization: 'Bearer ' + process.env.NAMESNIPER_API_KEY!,
  }));
  if (data?.success !== true) throw new Error('Invalid NameSniper response');
  return data.data;
}

const nameSniper = defineProvider({
  id: 'namesniper', name: 'NameSniper', upstream: 'namesniper', credentials: ['NAMESNIPER_API_KEY'],
  batchSize: 10, metered: true, bulk: false, maxRequests: 5,
  notes: ['One native request per label. Multiple words use AI generation. A single word requests alternatives.'],
  async suggest(query, tlds, limit) {
    const count = Math.min(limit, 30);
    const simple = /^[a-z0-9]+$/i.test(query);
    const data = simple ? await sniper('alternatives', { name: query, count }) :
      await sniper('generate', { description: query, count });
    const rows = z.array(z.object({ name: z.string() })).parse(simple ? data?.alternatives : data?.names);
    return expandDomains(rows.map(r => r.name).filter(n => /^[a-z0-9-]{1,63}$/i.test(n)), tlds).slice(0, limit);
  },
  async check(domains) {
    const records: CheckResult[] = [];
    for (const [name, suffixes] of groupLabels(domains)) {
      const tlds = suffixes.filter(tld => sniperTlds.has(tld));
      for (const tld of suffixes.filter(tld => !sniperTlds.has(tld))) {
        records.push(result(name + '.' + tld, 'unsupported', 'indexed', 'Extension outside NameSniper coverage.'));
      }
      if (!tlds.length) continue;
      const data = await sniper('check/domains', { name, tlds, details: true }).catch(error => {
        if (!records.length) throw error;
        // Preserve completed groups when the request budget is exhausted.
        // The shared matcher reports every omitted name as failed.
        return null;
      });
      if (!data) break;
      const rows = z.array(z.object({
        domain: z.string(), domainName: z.string(), available: z.boolean(),
        checkedAt: z.string().datetime({ offset: true }), status: z.enum(['available', 'taken', 'uncertain']).optional(),
        registration: z.object({ registrar: z.string().optional() }).optional(), error: z.string().optional(),
      })).parse(data?.results);
      for (const row of rows) {
        const domain = name + '.' + row.domain;
        if (!tlds.includes(row.domain) || ![domain, name].includes(row.domainName.toLowerCase())) continue;
        const registered = row.registration?.registrar && row.status === 'taken' && !row.available;
        const status = row.error ? 'failed' : registered ? 'registered' : 'unknown';
        records.push({ ...result(normalizeDomain(domain), status, registered ? 'whois' : 'indexed',
          registered ? 'NameSniper supplied a registry record.' : 'Mixed-source check cannot confirm registration.'),
          checkedAt: row.checkedAt });
      }
    }
    return records;
  },
});

export const services: SearchProvider[] = [nymwell, lookup, daemon, nameSniper];
