import { z } from 'zod';
import { normalizeDomain, splitDomain, tokenizeQuery } from '../../domain-utils.js';
import { json, reportPartial } from '../../http.js';
import { defineProvider, money, result, type CheckResult } from '../base.js';
import { callMcp } from '../mcp/client.js';

const name = z.string().min(3).max(254);
const minute = 60_000;
const day = 86_400_000;

const discoveryRow = z.object({
  input: name, status: z.string(), decided_by: z.string().nullish(),
});

export const remotify = defineProvider({
  id: 'remotify', name: 'Remotify Domain Discovery', upstream: 'rdap', batchSize: 20,
  credentials: [], optional: ['DOMAIN_DISCOVERY_API_KEY'],
  rateLimits: [{ units: 'requests', limit: 30, windowMs: minute }],
  notes: ['Public REST and MCP consume the same DNS and RDAP observations.'],
  async check(domains) {
    const key = process.env.DOMAIN_DISCOVERY_API_KEY?.trim();
    const data = await json('https://domain-discovery.remotify.run/v1/check', {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...(key && { Authorization: 'Bearer ' + key }) },
      body: JSON.stringify({ domains }),
    });
    if (data?.meta?.notice) reportPartial('Remotify returned a service notice');
    return z.array(z.unknown()).parse(data?.results).flatMap(item => {
      const parsed = discoveryRow.safeParse(item);
      if (!parsed.success) return [];
      const { input, status, decided_by } = parsed.data;
      const evidence = decided_by === 'dns' ? 'dns' : decided_by === 'rdap' ? 'rdap' : 'indexed';
      if (status === 'unsupported_tld' || status === 'invalid') {
        return [result(input, 'unsupported', evidence, 'Unsupported by Remotify')];
      }
      if (evidence === 'rdap' && ['registered', 'expired', 'redemption', 'pending_delete'].includes(status)) {
        return [result(input, 'registered', evidence, 'Remotify reports an existing RDAP object')];
      }
      return [result(input, status === 'reserved' ? 'reserved' : 'unknown', evidence,
        status === 'available' ? 'No matching RDAP object' : status === 'premium'
          ? 'Premium status without registration confirmation' : 'Inconclusive DNS or registry observation')];
    });
  },
});

// The Agent MCP project publishes the two allowed sites and the public,
// credential-free REST operation used by its local check_domain tool.
export function roc(id: 'domainroc' | 'namepopo', label: string) {
  const url = id === 'domainroc' ? 'https://www.domainroc.com' : 'https://www.namepopo.com';
  return defineProvider({
    id, name: label, upstream: 'domainroc', batchSize: 1, credentials: [],
    explicitOnly: true, estimates: true, cacheMs: 45_000,
    rateLimits: [
      { units: 'requests', limit: 5, windowMs: minute },
      { units: 'requests', limit: 200, windowMs: day },
    ],
    notes: ['Individual checks only. First-year USDT previews require checkout verification.'],
    async check([domain]) {
      const row = z.object({
        domain: name, status: z.string(), available: z.boolean().nullish(),
        flow: z.string().nullish(), price: z.object({ total_usdt: z.unknown() }).nullish(),
      }).parse(await json(url + '/api/public/domains/check?' + new URLSearchParams({ domain })));
      const { status, available, flow } = row;
      if (status === 'taken' && available === false) {
        return [result(row.domain, 'unavailable', 'registrar', 'Reported taken by the registrar')];
      }
      if (status === 'restricted' || status === 'blocked') {
        return [result(row.domain, 'restricted', 'registrar', 'Registrar restriction')];
      }
      if ((status === 'available' || status === 'premium') && available === true && flow === 'instant') {
        const amount = money(row.price?.total_usdt);
        return [result(row.domain, 'unknown', 'registrar', 'Instant-flow preview without registry confirmation',
          amount === undefined ? undefined : {
            currency: 'USDT', registrationCost: amount, premium: status === 'premium', exact: false,
            note: 'First-year preview only',
          })];
      }
      return [result(row.domain, 'unknown', 'registrar', 'Unconfirmed or requires manual review')];
    },
  });
}

export const tldmint = defineProvider({
  id: 'tldmint', name: 'TLDMint', upstream: 'cloudflare-dns', batchSize: 1, credentials: [],
  notes: ['Suggestions are filtered by DNS delegation. Always verify them independently.'],
  async suggest(query) {
    const params = new URLSearchParams({ q: query, mode: 'saas-ai', availableOnly: 'true' });
    const data = await json('https://tldmint.com/api/generate?' + params);
    return z.array(z.object({ domain: name })).parse(data?.results).map(r => r.domain);
  },
});

// Match the register URL format specified by the operator. Never visit the
// links, accept arbitrary prose as a domain, or copy the tool response.
function linkedNames(value: unknown): string[] {
  const content = typeof value === 'string' ? value : JSON.stringify(value);
  const links = /https:\/\/domainsearchking\.com\/go\/(?:spaceship\/)?([a-z0-9.-]+)(?=$|[\s"')\]?#])/gi;
  const names = new Set<string>();
  for (const m of content.matchAll(links)) {
    try { names.add(normalizeDomain(m[1])); } catch { continue; }
  }
  if (!names.size) throw new Error('No usable Domain Search King register links');
  return [...names];
}

export const searchKing = defineProvider({
  id: 'domain-search-king', name: 'Domain Search King', upstream: 'rdap',
  credentials: [], batchSize: 120,
  notes: ['REST subject to fair use. Contact the operator for commercial or high volume access.',
    'MCP ideas use affiliate links, 10 calls per UTC day.'],
  async check(domains) {
    const data = await json('https://domainsearchking.com/api/batch?d=' + domains.join(','));
    return Object.entries(z.record(z.boolean().nullable()).parse(data?.results)).map(([domain, available]) =>
      result(domain, available === false ? 'registered' : 'unknown', 'indexed',
        available === true ? 'Negative RDAP result, potentially cached up to 10 minutes' :
          available === false ? 'RDAP registration, potentially cached up to 24 hours' : 'RDAP check inconclusive'));
  },
  async suggest(query, tlds, limit) {
    const keyword = tokenizeQuery(query)[0];
    if (!keyword) return [];
    const pin = { id: 'domain-search-king', url: 'https://domainsearchking.com/api/mcp' };
    if (tlds.length === 1 && tlds[0] === 'com') {
      return callMcp({ ...pin, tool: 'find_available_domains' },
        { keyword, description: query, count: Math.min(limit, 24) }, linkedNames);
    }
    if (tlds.length > 6) reportPartial('Domain Search King pattern search accepts at most six extensions');
    return callMcp({ ...pin, tool: 'find_available_domains_by_pattern' },
      { keyword, tlds: tlds.slice(0, 6), position: 'all', limit: Math.min(limit, 200) }, linkedNames);
  },
});

const pin = { id: 'phani-domain-finder', url: 'https://domain-finder-theta.vercel.app/api/mcp' };
const checked = z.object({
  domain: name, status: z.string(), bucket: z.string(),
});
export const domainFinder = defineProvider({
  id: pin.id, name: 'Domain Finder (Sra1Phani)', upstream: 'rdap', batchSize: 10,
  credentials: [], bulk: false, maxRequests: 24,
  notes: ['The operator logs queries. Generation may use AI. Brand checks also query the npm namespace.'],
  async suggest(query, _tlds, limit) {
    return callMcp({ ...pin, tool: 'generate_names' },
      { description: query, useHacks: false, count: Math.min(limit, 50) },
      value => z.object({ candidates: z.array(checked) }).parse(value).candidates.map(r => r.domain));
  },
  async check(domains) {
    // The service expands a Cartesian product. Partition by extension to
    // avoid disclosing any unrequested names. An empty surfaces array asks
    // all developer registries, so request just one.
    const groups = new Map<string, string[]>();
    for (const domain of domains) {
      const { sld, tld } = splitDomain(domain);
      const names = groups.get(tld) ?? [];
      names.push(sld);
      groups.set(tld, names);
    }
    const out: CheckResult[] = [];
    for (const [tld, names] of groups) {
      try {
        const rows = await callMcp({ ...pin, tool: 'check_name' }, { names, tlds: [tld], surfaces: ['npm'] },
          value => z.object({ results: z.array(z.object({ domains: z.array(checked) })) }).parse(value).results);
        for (const row of rows.flatMap(r => r.domains)) {
          let domain: string;
          try { domain = normalizeDomain(row.domain); } catch { continue; }
          if (!names.some(sld => sld + '.' + tld === domain)) continue;
          const found = ['active', 'parked', 'deleting', 'expiring'].includes(row.status);
          out.push(result(domain, found ? 'registered' : row.status === 'reserved' ? 'reserved' : 'unknown',
            'rdap', found ? 'Domain Finder reports an RDAP registration' : 'Domain Finder RDAP signal only'));
        }
      } catch {
        for (const sld of names) out.push(result(sld + '.' + tld, 'failed', 'rdap', 'Domain Finder check failed'));
      }
    }
    return out;
  },
});
