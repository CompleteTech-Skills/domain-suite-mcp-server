import { z } from 'zod';
import { normalizeDomain } from '../../domain-utils.js';
import { json, ProviderError } from '../../http.js';
import { defineProvider, money, result, type CheckResult } from '../base.js';
import { callMcp } from '../mcp/client.js';

const pin = { id: 'getnamedot', url: 'https://getnamedot.com/mcp' };
const price = z.object({
  currency: z.string().regex(/^[a-z]{3}$/i), first_year: z.number().nonnegative(),
  renewal: z.number().nonnegative().nullish(), transfer: z.number().nonnegative().nullish(),
  min_years: z.number().int().positive().optional(), offer: z.string().optional(),
  regular_first_year: z.number().nonnegative().optional(),
});
const row = z.object({
  domain: z.string(), status: z.enum(['available', 'registered', 'auction', 'unknown']),
  source: z.enum(['registry_rdap', 'rdap', 'dns', 'reserved', 'invalid', 'none']).optional(),
  available: z.boolean().nullish(), premium: z.boolean().optional(),
  checked_at: z.string().datetime({ offset: true }).optional(), price: z.unknown(),
  auction: z.object({ ends_at: z.string().datetime({ offset: true }).nullish() }).nullish(),
});
type Row = z.infer<typeof row>;

function parseRows(data: unknown) {
  const records = z.array(z.unknown()).max(20);
  const rows = Array.isArray(data) ? records.parse(data) : z.object({ results: records }).parse(data).results;
  return rows.flatMap(item => {
    const parsed = row.safeParse(item);
    return parsed.success ? [parsed.data] : [];
  });
}

async function lookup(domains: string[]) {
  const key = process.env.GETNAMEDOT_API_KEY?.trim();
  if (!key) return callMcp({ ...pin, tool: 'check_domains' }, { domains }, parseRows);
  const url = new URL('https://getnamedot.com/api/v1/check');
  url.searchParams.set('domains', domains.join(','));
  return parseRows(await json(url, { headers: { 'X-API-Key': key } }));
}

function parseCheck(entry: Row): CheckResult {
  const { domain, status, source, premium } = entry;
  const rdap = source === 'registry_rdap' || source === 'rdap';
  const evidence = rdap ? 'rdap' : source === 'dns' ? 'dns' : 'indexed';
  const origin = { checkedAt: entry.checked_at, upstream: evidence === 'indexed' ? pin.id : evidence };
  if (source === 'invalid') return {
    ...result(domain, 'unsupported', evidence, 'GetNameDot rejected this domain'), ...origin,
  };
  if (source === 'reserved') return {
    ...result(domain, 'reserved', evidence, 'GetNameDot reports a reservation'), ...origin,
  };
  if (status === 'available' && entry.available === false || status !== 'available' && entry.available === true) {
    return { ...result(domain, 'failed', evidence, 'Inconsistent status and availability fields'), ...origin };
  }
  const parsed = price.safeParse(entry.price);
  const amount = parsed.success && !premium && status === 'available' ? parsed.data : undefined;
  const state = status === 'registered' ? 'registered' : status === 'auction' ? 'unavailable' : 'unknown';
  return {
    ...result(domain, state, evidence, 'GetNameDot reports ' + status +
      (premium ? ' with possible premium pricing.' : '.'), amount ? {
      currency: amount.currency, registrationCost: amount.first_year, minimumRegistrationYears: amount.min_years,
      renewalCost: money(amount.renewal), transferCost: money(amount.transfer), premium,
      promotion: amount.regular_first_year !== undefined ? 'Regular first year ' + amount.regular_first_year
        : amount.offer ? 'Promotional first year' : undefined,
      note: 'Catalog prices. RDAP and DNS cannot verify a registration quote.',
    } : undefined),
    ...origin,
  };
}

// suggest_domains specifies names but publishes no fixed output schema.
// Accept arrays of complete names or domain records. Ignore prose and links.
function suggestedNames(data: unknown) {
  const names = z.array(z.union([z.string(), z.object({ domain: z.string() })])).max(30);
  const rows = Array.isArray(data) ? names.parse(data) : z.object({ results: names }).parse(data).results;
  return rows.map(item => typeof item === 'string' ? item : item.domain);
}

export const getNameDot = defineProvider({
  id: pin.id, name: 'GetNameDot', upstream: 'rdap', credentials: [],
  optional: ['GETNAMEDOT_API_KEY'], batchSize: 20, estimates: true,
  notes: ['Free public MCP. A search key selects REST for checks. Auction search requires a full domain.'],
  rateLimits: [
    { units: 'domains', limit: 200, windowMs: 86_400_000 },
    { units: 'requests', limit: 60, windowMs: 60_000 },
  ],
  async check(domains) {
    return (await lookup(domains)).map(parseCheck);
  },
  async suggest(query, tlds, limit) {
    if (query.length > 200) throw new ProviderError('GetNameDot accepts up to 200 characters');
    const extensions = tlds.slice(0, Math.min(3, limit));
    if (!extensions.length) return [];
    const count = Math.min(10, Math.floor(limit / extensions.length));
    return callMcp({ ...pin, tool: 'suggest_domains' }, { query, tlds: extensions, count }, suggestedNames);
  },
  async resale(query) {
    const domain = normalizeDomain(query);
    const matches = (await lookup([domain])).filter(entry => normalizeDomain(entry.domain) === domain);
    if (matches.length !== 1) throw new ProviderError('Missing or duplicate GetNameDot result');
    const entry = matches[0];
    return entry.status === 'auction' && entry.available !== true ? [{
      domain, kind: 'auction', endsAt: entry.auction?.ends_at ?? undefined, asOf: entry.checked_at,
    }] : [];
  },
});
