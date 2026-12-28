import { z } from 'zod';
import { normalizeDomain, splitDomain } from '../../domain-utils.js';
import { reportPartial } from '../../http.js';
import { defineProvider, result, type CheckResult } from '../base.js';
import { callMcp } from './client.js';
import { candidates } from './names.js';

const go = { id: 'godaddy-mcp', url: 'https://mcp.godaddy.com' };
const instant = { id: 'instant-domain-search', url: 'https://mcp.instantdomainsearch.com/mcp' };

// The public servers document result fields but do not promise a stable
// envelope. Accept only named result arrays and the equivalent JSON list.
function rows(data: unknown) {
  const list = z.array(z.unknown()).max(100);
  if (Array.isArray(data)) return list.parse(data);
  const envelope = z.object({
    results: list.optional(), domains: list.optional(), suggestions: list.optional(), result: list.optional(),
  }).parse(data);
  return list.parse(envelope.results ?? envelope.domains ?? envelope.suggestions ?? envelope.result);
}

const goDomain = z.object({
  domain: z.string(),
  available: z.boolean().optional(),
  status: z.string().optional(),
  premium: z.boolean().optional(),
});
function goRows(data: unknown) {
  return rows(data).flatMap(value => {
    const row = goDomain.safeParse(value);
    if (row.success) return [row.data];
    reportPartial('Invalid GoDaddy search record.');
    return [];
  });
}

function goChecks(domains: string[]) {
  return callMcp({ ...go, tool: 'check_domain_availability' }, {
    domains: domains.join(','), currency: 'USD',
  }, goRows);
}

function auction(row: z.infer<typeof goDomain>) {
  return /^(?:in )?auction$/i.test(row.status ?? '');
}

function goResult(row: z.infer<typeof goDomain>) {
  if (auction(row)) return result(row.domain, 'unavailable', 'registrar', 'GoDaddy auction listing.');
  const status = row.status?.toLowerCase();
  if (row.available === false || status === 'taken') {
    return result(row.domain, 'unavailable', 'registrar', 'Reported unavailable by GoDaddy.');
  }
  if (status === 'premium' || row.premium) {
    return result(row.domain, 'unknown', 'registrar', 'Premium name. Registration eligibility is unconfirmed.');
  }
  if (row.available === true || status === 'available') {
    return result(row.domain, 'unknown', 'registrar', 'Reported available. Registry freshness is unspecified.');
  }
  return result(row.domain, 'failed', 'registrar', 'Unrecognized GoDaddy status.');
}

export const godaddy = defineProvider({
  id: go.id, name: 'GoDaddy MCP', upstream: 'godaddy',
  credentials: [], batchSize: 50, maxRequests: 16, requestsPerBatch: 8,
  notes: ['Public MCP. Use GoDaddy REST for explicit registry checks. No checkout tools or links are used.'],
  async check(domains) {
    return (await goChecks(domains)).map(goResult);
  },
  suggest(query, _tlds, limit) {
    return callMcp({ ...go, tool: 'suggest_domains' }, {
      query: query.slice(0, 300), limit: Math.min(limit, 100), currency: 'USD',
    }, data => goRows(data).map(row => row.domain));
  },
  async resale(query, tlds, limit) {
    const names = candidates(query, tlds, Math.min(limit, 50));
    if (!names.length) return [];
    const checks = await goChecks(names);
    return checks.filter(row => auction(row) && names.includes(normalizeDomain(row.domain)))
      .map(row => ({ domain: row.domain, kind: 'auction' }));
  },
});

const indexRow = z.object({
  label: z.string(), tld: z.string(), isRegistered: z.boolean().nullable(),
  listings: z.array(z.unknown()).nullish(),
});
function indexRows(data: unknown) {
  return rows(data).flatMap(value => {
    try {
      const row = indexRow.parse(value);
      return [{ ...row, domain: normalizeDomain(`${row.label}.${row.tld.replace(/^\./, '')}`) }];
    } catch {
      reportPartial('Invalid domain index record.');
      return [];
    }
  });
}

function indexCheck(domains: string[]) {
  return callMcp({ ...instant, tool: 'check_domain_availability' }, { domains }, indexRows);
}

export const instantSearch = defineProvider({
  id: instant.id, name: 'Instant Domain Search', upstream: 'instant-domain-search',
  credentials: [], batchSize: 50, maxRequests: 24, requestsPerBatch: 8,
  notes: ['Daily index of registry zones and DNS observations. Both hits and misses are indirect evidence.'],
  async check(domains): Promise<CheckResult[]> {
    return (await indexCheck(domains)).map(row => result(row.domain, 'unknown', 'indexed',
      row.listings?.length ? 'Aftermarket listing in daily index.' :
      row.isRegistered === true ? 'Observed in daily index.' :
      row.isRegistered === false ? 'Absent from daily index.' : 'No index coverage.'));
  },
  async suggest(query, tlds, limit) {
    const [seed] = candidates(query, tlds, 1);
    if (!seed) return [];
    const name = splitDomain(seed).sld;
    const count = Math.min(100, limit);
    const searches = [callMcp({ ...instant, tool: 'search_domains' }, {
      name, ...(tlds.length ? { tlds } : {}), limit: count,
    }, indexRows)];
    if (!tlds.length || tlds.includes('com')) {
      searches.push(callMcp({ ...instant, tool: 'generate_domain_variations' }, { name, limit: count }, indexRows));
    }
    const responses = await Promise.allSettled(searches);
    if (responses.every(r => r.status === 'rejected')) throw new Error('Index search failed');
    if (responses.some(r => r.status === 'rejected')) reportPartial('One index suggestion method failed.');
    return responses.flatMap(r => r.status === 'fulfilled' ? r.value.map(row => row.domain) : []).slice(0, count);
  },
  async resale(query, tlds, limit) {
    const names = candidates(query, tlds, Math.min(limit, 50));
    if (!names.length) return [];
    return (await indexCheck(names)).filter(row => names.includes(row.domain) && row.listings?.length)
      .map(row => ({ domain: row.domain, kind: 'indexed aftermarket' }));
  },
});
