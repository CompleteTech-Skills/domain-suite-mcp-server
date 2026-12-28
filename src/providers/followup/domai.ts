import { z } from 'zod';
import { normalizeDomain, splitDomain } from '../../domain-utils.js';
import { json, readText, request } from '../../http.js';
import { defineProvider, result } from '../base.js';

const base = 'https://api.domai.io/';
const auth = () => ({ headers: { Authorization: 'Token ' + process.env.DOMAI_TOKEN! } });
const status = z.literal('success');

async function inspect(domain: string) {
  const payload = await json(base + 'domains/EPPAvail/?' + new URLSearchParams({ domain }), auth());
  const data = z.object({
    domain: z.string(), status, timestamp: z.string(),
    result: z.object({
      availability: z.object({ registered: z.boolean(), reserved: z.boolean() }),
      market: z.object({ premium: z.boolean(), aftermarket: z.boolean(), priced: z.boolean() }),
      lifecycle: z.object({ in_redemption_period: z.boolean(), pending_delete: z.boolean() }),
    }),
  }).parse(payload);
  if (normalizeDomain(data.domain) !== domain) throw new Error('Mismatched EPP response');
  // The official example uses a redundant UTC suffix, e.g. +00:00Z.
  const checkedAt = z.string().datetime({ offset: true }).parse(data.timestamp.replace(/\+00:00Z$/, 'Z'));
  return { ...data.result, checkedAt };
}

const named = z.object({ domain: z.string() });
const suggestions = z.array(named);
const success = z.object({ status });

async function discover(query: string, tlds: string[], limit: number) {
  // Select one operator-configured source per invocation to bound metered calls.
  switch (process.env.DOMAI_SUGGESTION_MODE || 'suggest') {
    case 'suggest': {
      const params = new URLSearchParams({ query, TLDpreference: JSON.stringify(tlds.map(t => '.' + t)),
        results: String(Math.min(15, limit)) });
      const res = await request(base + 'intelligence/suggest/?' + params, auth());
      if (res.headers.get('content-type')?.split(';')[0].trim() !== 'text/event-stream') {
        throw new Error('Unexpected suggestion format');
      }
      // The Postman sample is a whitespace-separated sequence of names.
      // Where event frames are used, accept only data lines.
      const body = await readText(res);
      const lines = /^data:/m.test(body) ? body.split(/\r?\n/).filter(s => s.startsWith('data:')).map(s => s.slice(5)) : [body];
      return lines.join(' ').trim().split(/\s+/);
    }
    case 'variations': {
      const data = await json(base + 'intelligence/nameVariations/?' + new URLSearchParams({ query }), auth());
      return success.extend({ domains: suggestions }).parse(data).domains.map(row => row.domain);
    }
    case 'alternatives': {
      const domain = normalizeDomain(query);
      const data = await json(base + 'intelligence/closeAlternatives?' + new URLSearchParams({ domain }), auth());
      return success.extend({ results: suggestions }).parse(data).results.map(row => row.domain);
    }
    case 'registrations': {
      const data = await json(base + 'intelligence/keywordRegistrations?' + new URLSearchParams({ keyword: query }), auth());
      return success.extend({ results: z.object({ domains: suggestions }) }).parse(data).results.domains.map(row => row.domain);
    }
    default: throw new Error('Invalid suggestion mode');
  }
}

export const domai = defineProvider({
  id: 'domai', name: 'Domai.io', upstream: 'domai', credentials: ['DOMAI_TOKEN'],
  optional: ['DOMAI_SUGGESTION_MODE'], metered: true, batchSize: 1, maxRequests: 5,
  notes: ['EPP status and resale by exact name. Suggestions use suggest, variations, alternatives (exact name) or registrations (historical index).'],
  async check([domain]) {
    const { availability, lifecycle, market, checkedAt } = await inspect(domain);
    const state = availability.reserved ? 'reserved' : availability.registered ? 'registered' :
      lifecycle.in_redemption_period || lifecycle.pending_delete || market.aftermarket ? 'unavailable' : 'unknown';
    // The published response has a registration flag, not an affirmative
    // registrability flag. Unregistered names still require a positive check.
    return [{ ...result(domain, state, 'registry', market.premium ?
      'Premium EPP status. Registration eligibility unconfirmed.' : 'EPP record status only.'), checkedAt }];
  },
  async suggest(query, tlds, limit) {
    const names = await discover(query, tlds, limit);
    const valid = new Set<string>();
    for (const name of names) {
      try {
        const domain = normalizeDomain(name);
        if (tlds.includes(splitDomain(domain).tld)) valid.add(domain);
      } catch { continue; }
      if (valid.size >= limit) break;
    }
    return [...valid];
  },
  async resale(query) {
    const domain = normalizeDomain(query);
    const { market, checkedAt } = await inspect(domain);
    return market.aftermarket ? [{ domain, kind: market.priced ? 'priced listing' : 'aftermarket', asOf: checkedAt }] : [];
  },
});

export const domaiBasic = defineProvider({
  id: 'domai-basic', name: 'Domai.io Basic', upstream: 'domai', credentials: ['DOMAI_TOKEN'],
  metered: true, batchSize: 20, maxRequests: 2,
  notes: ['Lower-cost index and WHOIS evidence. Local limit of 20 names to bound GET request length.'],
  async check(domains) {
    const params = new URLSearchParams({ domains: JSON.stringify(domains) });
    const data = await json(base + 'domains/basicBulkAvail/?' + params, auth());
    const rows = success.extend({ results: z.array(z.unknown()) }).parse(data).results;
    return rows.flatMap(value => {
      const row = named.extend({ available: z.boolean() }).safeParse(value);
      if (!row.success) return [];
      return [result(row.data.domain, 'unknown', 'indexed', row.data.available ?
        'Basic index suggests availability.' : 'Basic index suggests a registration.')];
    });
  },
});
