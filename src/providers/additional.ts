import { services } from './additional/services.js';
import { registrars } from './additional/registrars.js';
import { z } from 'zod';
import { TtlCache } from '../cache.js';
import { expandDomains } from '../domain-utils.js';
import { json, ProviderError } from '../http.js';
import type { Price } from '../types.js';
import { defineProvider, money, result, type SearchProvider } from './base.js';
import { callMcp } from './mcp/client.js';

const amount = z.number().nonnegative().finite();
const periods = z.record(amount);

// Host.al prices are totals by period. A two-year total is not a first-year price.
function hostPrice(prices?: Record<string, number>, transfer?: number | null): Price | undefined {
  const term = [1, 2, 3].find(years => prices?.[years] !== undefined);
  if (!term && transfer == null) return;
  return {
    currency: 'EUR', minimumRegistrationYears: term,
    registrationCost: prices?.[1], totalInitialCost: term ? prices?.[term] : undefined,
    transferCost: transfer ?? undefined,
  };
}

const catalog = z.object({
  currency: z.literal('EUR'),
  domains: z.array(z.object({ tld: z.string(), register: periods, transfer: amount.nullish() })),
});
const hostCatalog = new TtlCache<z.infer<typeof catalog>>(60 * 60_000);
const hostRow = z.object({
  domain: z.string(), available: z.boolean().nullable(), status: z.string(),
  error: z.string().nullish(), price: periods.nullish(), transfer_price: amount.nullish(),
});

const hostAl = defineProvider({
  id: 'host-al', name: 'Host.al', upstream: 'host-al', credentials: [],
  batchSize: 10, bulk: false, explicitOnly: true, quotes: true,
  rateLimits: [
    { units: 'domains', limit: 10, windowMs: 60_000 },
    { units: 'domains', limit: 100, windowMs: 86_400_000 },
  ],
  notes: ['Explicit names only. No inventory scans or data resale. Results may be cached for 30 min or 24 h.'],
  async check(domains) {
    const query = new URLSearchParams({ domain: domains.join(',') });
    const response = z.object({
      results: z.array(z.unknown()).max(10),
      checked_at: z.string().datetime({ offset: true }),
    }).parse(await json('https://host.al/api/v1/domains/check?' + query));
    return response.results.flatMap(raw => {
      const row = hostRow.safeParse(raw);
      if (!row.success) return [];
      const { domain, available, status, error, price, transfer_price } = row.data;
      if (error || available === null || (available !== (status === 'available for registration'))) {
        return [result(domain, 'failed', 'registry', 'Host.al returned a failed or inconsistent check.')];
      }
      return [{ ...result(domain, available ? 'available' : 'unavailable', 'registry',
        'Host.al registry check. Some second-level .al extensions have local eligibility requirements.',
        available ? hostPrice(price ?? undefined, transfer_price) : undefined),
        checkedAt: response.checked_at }];
    });
  },
  async estimate(tld) {
    const data = await hostCatalog.getOrLoad('catalog', async () =>
      catalog.parse(await json('https://host.al/api/v1/catalog.json')));
    const row = data.domains.find(entry => entry.tld === '.' + tld);
    return row ? hostPrice(row.register, row.transfer) ?? null : null;
  },
});

const krillDomain = z.object({
  domain: z.string(), source: z.string(),
  status: z.enum(['available', 'registered', 'unsupported', 'unavailable']),
  currency: z.string().regex(/^[A-Z]{3}$/).optional(),
  tier: z.enum(['standard', 'premium']).optional(),
  registrationCost: z.string().optional(), renewalCost: z.string().optional(),
});
const krillResponse = z.object({
  names: z.array(z.object({ query: z.string(), domains: z.array(krillDomain).max(6) })).max(5),
  asOf: z.string().date(), notice: z.string(),
});

const openkrill = defineProvider({
  id: 'openkrill', name: 'OpenKrill Startup Name Check', upstream: 'cloudflare/iana-rdap',
  requestsPerBatch: 8,
  credentials: [], batchSize: 5, estimates: true,
  rateLimits: [
    { units: 'requests', limit: 60, windowMs: 60_000 },
    { units: 'requests', limit: 2500, windowMs: 86_400_000 },
  ],
  notes: ['Public MCP proxy for Cloudflare and RDAP. Results and pricing are indicative and cached up to five minutes.'],
  async check(domains) {
    return callMcp({ id: 'openkrill', url: 'https://names.openkrill.app/mcp', tool: 'check_domain_availability' },
      { names: domains }, value => krillResponse.parse(value).names.flatMap(name => name.domains.map(row => {
        const fromRdap = /\brdap\b/i.test(row.source);
        const cloudflare = /\bcloudflare\b/i.test(row.source);
        const price = money(row.registrationCost);
        // A positive can be inferred from RDAP absence. Never promote a proxy answer to a registry check.
        return {
          ...result(row.domain, row.status === 'available' ? 'unknown' : row.status, fromRdap ? 'rdap' : 'indexed',
            'OpenKrill proxy indication. Confirm with a registrar.', price === undefined ? undefined : {
              exact: false, currency: row.currency ?? 'UNKNOWN', registrationCost: price,
              renewalCost: money(row.renewalCost), premium: row.tier ? row.tier === 'premium' : undefined,
            }),
          upstream: fromRdap ? 'iana-rdap' : cloudflare ? 'cloudflare' : 'cloudflare/iana-rdap',
        };
      })));
  },
});

async function valulyPost(path: 'suggest' | 'suggest/check', body: { idea: string } | { domain: string }) {
  return json('https://valuly.ai/api/' + path, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + process.env.VALULY_API_KEY!, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}
let valulyCheckAfter = 0;

const valuly = defineProvider({
  id: 'valuly', name: 'Valuly', upstream: 'valuly', credentials: ['VALULY_API_KEY'],
  batchSize: 1, explicitOnly: true, bulk: false, metered: true, quotes: true,
  rateLimits: [{ units: 'requests', limit: 20, windowMs: 3_600_000 }],
  notes: ['Only labels are imported from the generator. Availability, trademark clearance and appraisal values are not implied.',
    'A language model may read the idea. Check a single finalist separately through the Porkbun proxy.'],
  async suggest(query, tlds, limit) {
    const data = z.object({
      success: z.literal(true), ok: z.literal(true),
      suggestions: z.array(z.object({ label: z.string() })).max(24),
    }).parse(await valulyPost('suggest', { idea: query.slice(0, 400) }));
    const labels = data.suggestions.map(row => row.label).filter(label => /^[a-z0-9]{3,20}$/i.test(label));
    return expandDomains(labels, tlds).slice(0, limit);
  },
  async check([domain]) {
    if (Date.now() < valulyCheckAfter) throw new ProviderError('Valuly registrar check cooling down', 429,
      Math.ceil((valulyCheckAfter - Date.now()) / 1000));
    valulyCheckAfter = Date.now() + 10_000;
    const data = z.object({
      success: z.literal(true), domain: z.string(), source: z.literal('porkbun'),
      status: z.enum(['unregistered', 'taken', 'registered', 'marketed', 'unverified']),
      retryAfterMs: amount.nullish(), checkedAt: z.string().datetime({ offset: true }),
      premium: z.boolean().nullish(), currency: z.string().regex(/^[A-Z]{3}$/).nullish(),
      price: amount.nullish(), renewalPrice: amount.nullish(),
    }).parse(await valulyPost('suggest/check', { domain }));
    if (data.retryAfterMs) {
      valulyCheckAfter = Math.max(valulyCheckAfter, Date.now() + data.retryAfterMs);
      throw new ProviderError('Valuly registrar quota reached', 429, Math.ceil(data.retryAfterMs / 1000));
    }
    const status = data.status === 'unregistered' || data.status === 'unverified' ? 'unknown' : 'registered';
    return [{
      ...result(data.domain, status, 'registrar', 'Valuly registrar proxy. Unregistered alone cannot confirm registrability.',
        data.status === 'unregistered' && data.price != null ? {
          currency: data.currency ?? 'UNKNOWN', reportedAmount: data.price, renewalCost: data.renewalPrice ?? undefined,
          premium: data.premium ?? undefined, note: 'Porkbun price via Valuly. Registration period not supplied.',
        } : undefined),
      checkedAt: data.checkedAt, upstream: 'porkbun',
    }];
  },
});

export const providers: SearchProvider[] = [hostAl, openkrill, valuly, ...registrars, ...services];
