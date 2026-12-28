import { z } from 'zod';
import { normalizeDomain, splitDomain } from '../../domain-utils.js';
import { readText, request } from '../../http.js';
import { defineProvider, result, type CheckResult } from '../base.js';
import { callMcp } from './client.js';

const rapid = {
  id: 'rapidtoolset', url: 'https://rapidtoolset.com/api/mcp',
  tokenEnv: 'RAPIDTOOLSET_MCP_TOKEN', tool: 'domain_availability_checker',
};
const lookup = z.object({ domain: z.string(), status: z.enum(['registered', 'available', 'unknown']) });

export const rapidToolset = defineProvider({
  id: rapid.id, name: 'RapidToolSet', upstream: 'rapidtoolset', credentials: [rapid.tokenEnv],
  batchSize: 1, bulk: false, explicitOnly: true,
  notes: ['Explicit public WHOIS checks. The service reads only the first 16 KiB of a registration record.'],
  async check([domain]) {
    return callMcp(rapid, { domain }, data => {
      const row = lookup.parse(data);
      return [result(row.domain, row.status === 'registered' ? 'registered' : 'unknown', 'whois',
        row.status === 'registered' ? 'WHOIS registration observed.' :
          row.status === 'available' ? 'WHOIS no-match wording cannot confirm availability.' : 'Unrecognized WHOIS response.')];
    });
  },
});

const tr = { id: 'whois-info-tr', url: 'https://whois.info.tr/api/mcp.php' };
const availability = z.object({
  domain: z.string().optional(), availability: z.enum(['registered', 'available', 'unknown']),
  source: z.object({ protocol: z.string() }).optional(), queriedAt: z.string().datetime({ offset: true }).optional(),
  cached: z.boolean().optional(),
});
const list = z.array(z.unknown()).max(160);
const unsupported = z.object({ error: z.object({ code: z.literal('UNSUPPORTED_TLD') }) });

function parseTr(raw: unknown, fallback?: string): CheckResult[] {
  const parsed = availability.safeParse(raw);
  if (!parsed.success) return [];
  const row = parsed.data;
  const name = row.domain ?? fallback;
  if (!name) return [];
  const source = row.source?.protocol.toLowerCase();
  const evidence = source === 'rdap' || source === 'whois' ? source : 'indexed';
  const registered = row.availability === 'registered';
  return [{
    ...result(name, registered ? 'registered' : 'unknown', row.cached && !row.queriedAt ? 'indexed' : evidence,
      registered ? 'Public registration observed.' : 'RDAP or WHOIS screening cannot establish registrability.'),
    checkedAt: row.queriedAt,
  }];
}

export const whoisInfoTr = defineProvider({
  id: tr.id, name: 'whois.info.tr', upstream: tr.id, credentials: [], batchSize: 10, suggestCost: true,
  requestsPerBatch: 8,
  rateLimits: [{ units: 'requests', limit: 60, windowMs: 60_000 }, { units: 'domains', limit: 40, windowMs: 60_000 }],
  notes: ['Public RDAP and WHOIS. Upstream caches registrations for three minutes and open results for one minute.'],
  async check(domains) {
    if (domains.length === 1) {
      const [domain] = domains;
      const res = await request('https://whois.info.tr/api/check.php?' + new URLSearchParams({ domain }), {}, [422]);
      const raw = JSON.parse(await readText(res));
      if (res.status === 422) {
        unsupported.parse(raw);
        return [result(domain, 'unsupported', 'indexed', 'No public RDAP or WHOIS server for this extension.')];
      }
      return parseTr(raw, domain);
    }
    return callMcp({ ...tr, tool: 'check_availability' }, { domains }, raw => {
      const results = Array.isArray(raw) ? list.parse(raw) : z.object({ results: list }).parse(raw).results;
      return results.flatMap(row => parseTr(row));
    });
  },
  async suggest(query, tlds, limit) {
    const label = query.replace(/\s+/g, '');
    if (!/^[\p{L}\p{M}\p{N}-]+$/u.test(label)) return [];
    const name = splitDomain(normalizeDomain(label + '.com')).sld;
    return callMcp({ ...tr, tool: 'scan_name' }, { name }, raw => {
      const { available } = z.object({ available: list }).parse(raw);
      return available.flatMap(value => {
        try {
          const domain = normalizeDomain(typeof value === 'string' ? value : z.object({ domain: z.string() }).parse(value).domain);
          const parts = splitDomain(domain);
          return parts.sld === name && tlds.includes(parts.tld) ? [domain] : [];
        } catch { return []; }
      }).slice(0, limit);
    });
  },
});
