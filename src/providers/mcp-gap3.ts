import { z } from 'zod';
import { normalizeDomain } from '../domain-utils.js';
import { json, ProviderError } from '../http.js';
import { callMcp } from './mcp/client.js';
import { defineProvider, result, money, type SearchProvider } from './base.js';

// The public demo is a documented API in the publisher's llms.txt.
// Request only registration data. Never negotiate payment or send a brief.
const registration = z.object({
  domain: z.string(),
  registration: z.object({
    registered: z.boolean(),
    retrieved_at: z.string().datetime({ offset: true }),
  }).nullable(),
  unavailable: z.array(z.string()),
});

const quantAgentShop = defineProvider({
  id: 'quantagentshop', name: 'Quant Agent Shop public demo', upstream: 'rdap',
  credentials: ['QUANTAGENTSHOP_PUBLIC_SEARCH'],
  explicitOnly: true, metered: true, batchSize: 1, bulk: false, concurrency: 1,
  maxRequests: 1, rateLimits: [{ units: 'requests', limit: 5, windowMs: 86_400_000 }],
  notes: [
    'For public names only. Set QUANTAGENTSHOP_PUBLIC_SEARCH=true to consent to URL logging by the demo.',
    'Select explicitly under the metered gate for the five-call daily allowance. No payment is attempted.',
  ],
  async check([domain]) {
    if (process.env.QUANTAGENTSHOP_PUBLIC_SEARCH !== 'true') {
      throw new ProviderError('Demo URL logging consent required');
    }
    const params = new URLSearchParams({ domain, parts: 'registration' });
    const value = registration.parse(await json('https://quantagentshop.com/demo/domain-lookup?' + params));
    if (normalizeDomain(value.domain) !== domain || value.unavailable.includes('registration') || !value.registration) {
      return [result(domain, 'failed', 'rdap', 'Missing or inconsistent registration report')];
    }
    const { registered, retrieved_at: checkedAt } = value.registration;
    const row = registered
      ? result(domain, 'registered', 'rdap', 'Registration reported by the RDAP proxy')
      : result(domain, 'unknown', 'rdap', 'RDAP absence cannot establish availability');
    return [{ ...row, checkedAt }];
  },
});

const dbrijBase = 'https://api.dbrij.com/api/v1';
const envelope = z.object({ success: z.literal(true), data: z.array(z.unknown()) });
const kobo = z.number().int().safe().nonnegative().nullish();
const common = z.object({ domain: z.string(), available: z.boolean(), premium: z.boolean() });
const publicRow = common.extend({
  registrable: z.boolean(), unsellableReason: z.string().nullish(),
  priceNgnMinor: kobo, renewPriceNgnMinor: kobo,
});
const partnerRow = common.extend({
  currency: z.literal('NGN'), priceMinor: kobo, renewalMinor: kobo, reason: z.string().nullish(),
});

function ngn(first: number | null | undefined, renewal: number | null | undefined, premium: boolean) {
  return first == null ? undefined : {
    currency: 'NGN', minimumRegistrationYears: 1, registrationCost: first / 100, premium,
    renewalCost: renewal == null || premium ? undefined : renewal / 100,
  };
}

async function searchDbrij(query: string, scope: 'global' | 'ng') {
  const raw = await json(dbrijBase + '/domains/search', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ query, scope }),
  });
  return envelope.parse(raw).data.flatMap(row => {
    const parsed = publicRow.safeParse(row);
    return parsed.success ? [parsed.data] : [];
  });
}

const dbrij = defineProvider({
  id: 'dbrij', name: 'Dbrij Domains', upstream: 'dbrij', credentials: [],
  batchSize: 1, bulk: false, quotes: true,
  notes: ['Public global and Nigerian catalogues. Quotes cover one year.'],
  async check([domain]) {
    const rows = await searchDbrij(domain, domain.endsWith('.ng') ? 'ng' : 'global');
    return rows.map(row => {
      if (!row.registrable || row.unsellableReason) {
        return result(row.domain, 'restricted', 'registrar', 'Not sold through Dbrij');
      }
      if (!row.available) return result(row.domain, 'unavailable', 'registrar', 'Dbrij reports unavailable');
      return result(row.domain, row.premium ? 'premium' : 'available', 'registrar',
        'Dbrij reseller indication', ngn(row.priceNgnMinor, row.renewPriceNgnMinor, row.premium));
    });
  },
  async suggest(query, tlds) {
    const label = query.replace(/\s+/g, '');
    if (!label || label.length > 253) return [];
    const local = (tld: string) => tld === 'ng' || tld.endsWith('.ng');
    const rows = tlds.some(tld => !local(tld)) ? await searchDbrij(label, 'global') : [];
    if (tlds.some(local)) rows.push(...await searchDbrij(label, 'ng'));
    return rows.filter(r => r.available && r.registrable && !r.unsellableReason).map(r => r.domain);
  },
});

const partner = defineProvider({
  id: 'dbrij-partner', name: 'Dbrij Domains partner', upstream: 'dbrij',
  credentials: ['DBRIJ_KEY'], batchSize: 20, quotes: true, metered: true,
  notes: ['Authorized partners only. Premium names cannot be bought via the partner API.'],
  async check(domains) {
    const raw = await json(dbrijBase + '/partner/domains/check', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + process.env.DBRIJ_KEY },
      body: JSON.stringify({ domains }),
    });
    return envelope.parse(raw).data.flatMap(item => {
      const parsed = partnerRow.safeParse(item);
      if (!parsed.success) return [];
      const row = parsed.data;
      if (row.premium) return [result(row.domain, 'restricted', 'registrar', 'Premium name outside partner offer')];
      if (!row.available) return [result(row.domain, 'unavailable', 'registrar', 'Dbrij partner reports unavailable')];
      if (row.reason) return [result(row.domain, 'unknown', 'registrar', 'Ambiguous partner response')];
      const price = ngn(row.priceMinor, row.renewalMinor, false);
      return [result(row.domain, 'available', 'registrar', 'Dbrij partner indication',
        price ? { ...price, feesIncluded: true } : undefined)];
    });
  },
});

const winnrRow = z.object({
  domain: z.string(), available: z.boolean(), error: z.string().nullish(),
  price: z.union([z.number(), z.string()]).nullish(),
});
const winnr = defineProvider({
  id: 'winnr', name: 'Winnr', upstream: 'winnr', batchSize: 100, credentials: [],
  quotes: true, requestsPerBatch: 8, concurrency: 1,
  notes: ['Live registrar quotes in USD. Term unknown. Winnr may block unsupported extensions.'],
  async check(domains) {
    return callMcp({ id: 'winnr', url: 'https://mcp.winnr.app/mcp', tool: 'winnr_search_domains_bulk' },
      { domains }, value => {
        const { data } = z.object({ data: z.object({ results: z.array(z.unknown()) }) }).parse(value);
        return data.results.flatMap(item => {
          const parsed = winnrRow.safeParse(item);
          if (!parsed.success) return [];
          const row = parsed.data;
          if (row.error) return [result(row.domain, 'unknown', 'registrar', 'Winnr returned a lookup error')];
          if (!row.available) return [result(row.domain, 'unavailable', 'registrar', 'Unavailable through Winnr')];
          const reportedAmount = money(row.price);
          return [result(row.domain, 'available', 'registrar', 'Live reseller indication',
            reportedAmount == null ? undefined : { currency: 'USD', reportedAmount })];
        });
      });
  },
});

export const providers: SearchProvider[] = [quantAgentShop, dbrij, partner, winnr];
