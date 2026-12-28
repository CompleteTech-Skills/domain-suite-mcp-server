import { z } from 'zod';
import { normalizeDomain, splitDomain, tokenizeQuery } from '../../domain-utils.js';
import { reportPartial } from '../../http.js';
import { defineProvider, result, type CheckResult } from '../base.js';
import { callMcp } from '../mcp/client.js';

// These two operators publish per-name semantics but no stable outer envelope.
// Accept only domain-valued JSON fields and complete, typed status rows.
// Never mine surrounding prose, links or tool instructions for names.
function collect<T>(raw: unknown, schema: z.ZodType<T>): T[] {
  const found: T[] = [];
  let remaining = 512;
  function visit(node: unknown, depth: number): void {
    if (!node || typeof node !== 'object' || depth > 4 || remaining-- <= 0) return;
    if (Object.hasOwn(node, 'domain')) {
      const row = schema.safeParse(node);
      if (row.success) found.push(row.data);
      return;
    }
    for (const value of Object.values(node).slice(0, 100)) visit(value, depth + 1);
  }
  visit(raw, 0);
  return found;
}

function ideas(raw: unknown) {
  const found = new Set<string>();
  for (const { domain } of collect(raw, z.object({ domain: z.string() }))) {
    try { found.add(normalizeDomain(domain)); } catch { continue; }
  }
  if (!found.size) throw new Error('No typed domain suggestions');
  return [...found];
}

const naming = { id: 'namingworks', url: 'https://namingworks.com/mcp' };
const verdict = z.object({ domain: z.string(), status: z.enum(['available', 'taken', 'unknown']) });

export const namingworks = defineProvider({
  id: naming.id, name: 'NamingWorks', upstream: 'verisign-whois',
  credentials: [], batchSize: 10, bulk: false,
  notes: ['Names by NamingWorks.com. Supports .com only. WHOIS nonappearance is inconclusive.'],
  async suggest(description, tlds, limit) {
    if (!tlds.includes('com')) return [];
    return callMcp({ ...naming, tool: 'find_available_com_names' },
      { description, max_results: Math.min(15, limit) }, value =>
        ideas(value).filter(domain => splitDomain(domain).tld === 'com'));
  },
  async check(domains) {
    const names = domains.filter(name => splitDomain(name).tld === 'com');
    const rows = domains.filter(name => !names.includes(name))
      .map(d => result(d, 'unsupported', 'whois', 'NamingWorks supports .com only'));
    if (!names.length) return rows;
    const replies = await callMcp({ ...naming, tool: 'check_com' }, { names }, raw => collect(raw, verdict));
    for (const row of replies) {
      try { if (!names.includes(normalizeDomain(row.domain))) continue; } catch { continue; }
      rows.push(result(row.domain, row.status === 'taken' ? 'unavailable' : 'unknown',
        'whois', 'NamingWorks .com WHOIS observation'));
    }
    return rows;
  },
});

const gateway = { id: 'pipeworx-domains', url: 'https://gateway.pipeworx.io/domains/mcp' };
const statusRow = z.object({ domain: z.string(), available: z.boolean() });

export const pipeworx = defineProvider({
  id: gateway.id, name: 'Pipeworx Domains', upstream: 'rdap',
  credentials: [], batchSize: 15, bulk: false, maxRequests: 24,
  rateLimits: [{ units: 'requests', limit: 50, windowMs: 86_400_000 }],
  notes: ['Third-party RDAP gateway. Anonymous tier. Keyword variations are ideas only.'],
  async suggest(query, tlds) {
    const keyword = tokenizeQuery(query).join('').slice(0, 63);
    if (!keyword) return [];
    if (tlds.length > 10) reportPartial('Pipeworx ideas cover at most ten extensions');
    return callMcp({ ...gateway, tool: 'find_available_domains' },
      { keyword, tlds: tlds.slice(0, 10) }, ideas);
  },
  async check(domains) {
    const groups = new Map<string, string[]>();
    for (const domain of domains) {
      const { sld, tld } = splitDomain(domain);
      const tlds = groups.get(sld) ?? [];
      tlds.push(tld);
      groups.set(sld, tlds);
    }
    const results: CheckResult[] = [];
    for (const [name, tlds] of groups) {
      try {
        const rows = await callMcp({ ...gateway, tool: 'check_availability' }, { name, tlds },
          value => collect(value, statusRow));
        for (const row of rows) {
          let domain: string;
          try { domain = normalizeDomain(row.domain); } catch { continue; }
          if (!tlds.some(tld => name + '.' + tld === domain)) continue;
          results.push(result(domain, row.available ? 'unknown' : 'unavailable', 'rdap',
            'Pipeworx RDAP result, no registration quote'));
        }
      } catch {
        for (const tld of tlds) results.push(result(name + '.' + tld, 'failed', 'rdap', 'Pipeworx gateway failed'));
      }
    }
    return results;
  },
});
