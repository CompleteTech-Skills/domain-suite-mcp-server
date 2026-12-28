import { domainToUnicode } from 'node:url';
import { z } from 'zod';
import { normalizeDomain, splitDomain } from '../domain-utils.js';
import { json, ProviderError } from '../http.js';
import { defineProvider, result, type SearchProvider } from './base.js';

const russianIdn = 'xn--p1ai';
const invalid = () => new ProviderError('Axelname returned an invalid response');

async function read(operation: 'domain_available' | 'steal_search', params: Record<string, string>) {
  const data = await json('https://my.axelname.ru/rest/' + operation + '/', {
    method: 'POST', body: new URLSearchParams({ ...params, token: process.env.AXELNAME_TOKEN! }),
  });
  if (data?.result === 'error' && data.error_code === 'ACCESS_DENIED') {
    if (['Rate limit exceeded', 'Auth rate limit exceeded'].includes(data.error_text)) {
      throw new ProviderError('Axelname quota exceeded', 429, undefined, true);
    }
    throw new ProviderError('Axelname denied access');
  }
  return data;
}

function releaseDate(raw: string | undefined) {
  const parts = raw?.match(/^(\d{2})\.(\d{2})\.(\d{4})$/);
  if (!parts) return;
  const date = parts[3] + '-' + parts[2] + '-' + parts[1];
  const parsed = new Date(date);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().startsWith(date) ? date : undefined;
}

const expiring = z.object({
  result: z.literal('success'), code: z.literal('OK'),
  list: z.array(z.object({ domain: z.string(), freedate: z.string().optional() })).max(100),
});

export const providers: SearchProvider[] = [defineProvider({
  id: 'axelname', name: 'Axelname', upstream: 'axelname',
  credentials: ['AXELNAME_TOKEN'], batchSize: 1, metered: true, concurrency: 1,
  // Stay inside the more restrictive per-IP WHOIS ceilings across both operations.
  rateLimits: [
    { units: 'requests', limit: 30, windowMs: 60_000 },
    { units: 'requests', limit: 700, windowMs: 3_600_000 },
  ],
  notes: ['WHOIS is informational only. Release dates are estimates. No backorders or bids.'],
  async check([domain]) {
    if (!domain.endsWith('.ru') && !domain.endsWith('.' + russianIdn) && !domain.endsWith('.ru.net')) {
      return [result(domain, 'unsupported', 'whois', 'Outside documented Axelname zones.')];
    }
    const data = await read('domain_available', { domain });
    if (data?.result === 'error' && data.error_text === 'Parameter DOMAIN has invalid format') {
      return [result(domain, 'unsupported', 'whois', 'Unsupported name or zone.')];
    }
    if (data?.result !== 'success') throw invalid();
    if (data.code === 'FREE') return [result(domain, 'unknown', 'whois', 'WHOIS absence requires a registry check.')];
    if (data.code === 'EXISTS') return [result(domain, 'registered', 'whois', 'WHOIS reports an existing registration.')];
    throw invalid();
  },
  async resale(query, tlds, limit) {
    const scopes = ['ru', russianIdn].filter(tld => !tlds.length || tlds.includes(tld));
    if (!scopes.length) return [];
    const params: Record<string, string> = { search: query };
    if (scopes.length === 1) params.zone = scopes[0] === 'ru' ? 'ru' : 'rf';
    // Search accepts Cyrillic names, including the Unicode suffix.
    try { params.search = domainToUnicode(normalizeDomain(query)); } catch { /* Keyword search */ }
    const data = await read('steal_search', params);
    if (data?.result === 'error' && data.error_code === 'ERROR' && data.error_text === 'Nothing found') return [];
    const rows = expiring.safeParse(data);
    if (!rows.success) throw invalid();
    const seen = new Set<string>();
    return rows.data.list.flatMap(row => {
      let domain;
      try { domain = normalizeDomain(row.domain); } catch { return []; }
      if (!scopes.includes(splitDomain(domain).tld) || seen.has(domain)) return [];
      seen.add(domain);
      return [{ domain, kind: 'expiring (estimated release)', endsAt: releaseDate(row.freedate) }];
    }).slice(0, limit);
  },
})];
