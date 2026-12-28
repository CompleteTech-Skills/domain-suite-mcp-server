import { z } from 'zod';
import { normalizeDomain, splitDomain } from '../domain-utils.js';
import { json, readText, request } from '../http.js';
import type { Listing, Price } from '../types.js';
import { defineProvider, result, type CheckResult, type SearchProvider } from './base.js';

const amount = z.object({ amount: z.number().finite().nonnegative(), currency: z.string().regex(/^[A-Z]{3}$/) });
const rate = z.discriminatedUnion('type', [
  z.object({ type: z.literal('PER_YEAR'), price: amount }),
  z.object({ type: z.literal('MULTI_YEAR'), price: z.record(amount) }),
]);
const pricing = z.object({ registrationPrice: rate, renewalPrice: rate.optional() });
const availability = z.object({
  domain: z.string(), availability: z.boolean(), supported: z.boolean(), isPremium: z.boolean().optional(),
  pricingDetails: z.unknown(), durationValidationInYears: z.object({ min: z.number().int().positive() }).optional(),
});

function namefiPrice(row: z.infer<typeof availability>): Price | undefined {
  const parsed = pricing.safeParse(row.pricingDetails);
  if (!parsed.success) return;
  const { registrationPrice: registration, renewalPrice: renewal } = parsed.data;
  const years = row.durationValidationInYears?.min;
  // Namefi's MULTI_YEAR map contains complete term costs. A quoted two-year
  // total does not imply that the first year costs half that amount.
  const initial = registration.type === 'PER_YEAR' ? registration.price : years && registration.price[years];
  if (!initial) return;
  const annual = registration.type === 'PER_YEAR';
  const renewalRate = renewal?.type === 'PER_YEAR' ? renewal.price : years && renewal?.price[years];
  const sameCurrency = renewalRate && renewalRate.currency === initial.currency;
  return {
    currency: initial.currency, premium: row.isPremium, minimumRegistrationYears: years,
    registrationCost: annual || years === 1 ? initial.amount : undefined,
    totalInitialCost: years ? Number((annual ? initial.amount * years : initial.amount).toFixed(8)) : undefined,
    renewalCost: sameCurrency && (renewal?.type === 'PER_YEAR' || years === 1) ? renewalRate.amount : undefined,
    renewalTermCost: sameCurrency && renewal?.type === 'MULTI_YEAR' ? renewalRate.amount : undefined,
  };
}

const search = 'https://api.namefi.io/v-next/search/';
const namefi = defineProvider({
  id: 'namefi', name: 'Namefi', upstream: 'namefi', credentials: [], batchSize: 20, quotes: true,
  rateLimits: [{ units: 'requests', limit: 60, windowMs: 60_000 }],
  notes: ['Public availability and pricing. Checks lack a registry freshness guarantee.'],
  async check(domains) {
    const single = domains.length === 1;
    const params = new URLSearchParams();
    for (const domain of domains) params.append(single ? 'domain' : 'domains[]', domain);
    const response = await json(search + (single ? 'availability?' : 'bulk-availability?') + params);
    const rows: unknown[] = single ? [response] : z.array(z.unknown()).parse(response);
    return rows.flatMap((entry): CheckResult[] => {
      const parsed = availability.safeParse(entry);
      if (!parsed.success) return [];
      const row = parsed.data;
      if (!row.supported) return [result(row.domain, 'unsupported', 'registrar', 'Unsupported by Namefi.')];
      if (!row.availability) return [result(row.domain, 'unavailable', 'registrar', 'Unavailable at Namefi.')];
      return [result(row.domain, row.isPremium ? 'premium' : 'available', 'registrar',
        'Reported available by Namefi. Registry freshness is unspecified.', namefiPrice(row))];
    });
  },
});

const feed = z.object({
  type: z.enum(['data-group', 'data-feed']),
  data: z.object({ domains: z.array(z.object({ domain: z.string(), status: z.string() })) }),
});

// Only the explicitly marked marketplace results are for sale. Ignore generated
// names, notices, remote URLs and every other event in the AI search stream.
function marketplace(body: string, tlds: string[], limit: number): Listing[] {
  const listings = new Map<string, Listing>();
  for (const block of body.split(/\r?\n\r?\n/)) {
    const lines = block.split(/\r?\n/);
    const event = lines.find(line => line.startsWith('event:'))?.slice(6).trim() ?? 'message';
    if (event === 'error') throw new Error('Namefi search failed.');
    if (event === 'done') break;
    if (event !== 'message') continue;
    const data = lines.filter(line => line.startsWith('data:')).map(line => line.slice(5)).join('\n');
    if (!data) continue;
    const parsed = feed.safeParse(JSON.parse(data));
    if (!parsed.success) continue;
    for (const row of parsed.data.data.domains) {
      if (row.status !== 'for-sale') continue;
      try {
        const domain = normalizeDomain(row.domain);
        if (!tlds.length || tlds.includes(splitDomain(domain).tld)) {
          listings.set(domain, { domain, kind: 'for sale' });
        }
      } catch { continue; }
      if (listings.size === limit) return [...listings.values()];
    }
  }
  return [...listings.values()];
}

const namefiSearch = defineProvider({
  id: 'namefi-search', name: 'Namefi authenticated search', upstream: 'namefi',
  credentials: ['NAMEFI_API_KEY'], batchSize: 1, metered: true, maxRequests: 1,
  rateLimits: [{ units: 'requests', limit: 60, windowMs: 60_000 }],
  notes: ['Marketplace queries are sent to Namefi AI. No model overrides or order operations.'],
  async suggest(query, tlds, limit) {
    const params = new URLSearchParams({ query, page: '1', pageSize: String(limit) });
    for (const tld of tlds) params.append('selectedTlds[]', tld);
    const response = await json(search + 'suggestions?' + params, {
      headers: { 'x-api-key': process.env.NAMEFI_API_KEY! },
    });
    return z.object({ domains: z.array(z.string()).max(100) }).parse(response).domains.slice(0, limit);
  },
  async resale(query, tlds, limit) {
    const response = await request(search + 'ai', {
      method: 'POST',
      headers: { 'x-api-key': process.env.NAMEFI_API_KEY!, 'content-type': 'application/json', accept: 'text/event-stream' },
      body: JSON.stringify({ query, selectedTlds: tlds }),
    }, [], { retry: false });
    if (response.headers.get('content-type')?.split(';')[0].trim() !== 'text/event-stream') {
      throw new Error('Expected Namefi event stream.');
    }
    return marketplace(await readText(response), tlds, limit);
  },
});

const stamp = z.string().datetime({ offset: true });
const domainReport = z.object({
  domain: z.string(), found: z.boolean(), fetchedAt: stamp,
  rdapState: z.enum(['found', 'not_found', 'unavailable']),
});

const domainSense = defineProvider({
  id: 'domainsense', name: 'DomainSense', upstream: 'iana-rdap',
  credentials: [], batchSize: 1, explicitOnly: true, bulk: false,
  notes: ['Public names only. DomainSense may retain results and publish observations.'],
  async check([domain]) {
    const row = domainReport.parse(await json('https://domainsense.org/api/domain/' + domain));
    const check = row.rdapState === 'unavailable' ? result(row.domain, 'failed', 'rdap', 'RDAP unavailable.')
      : row.found && row.rdapState === 'found' ? result(row.domain, 'registered', 'rdap', 'DomainSense found an RDAP record.')
      : result(row.domain, 'unknown', 'rdap', 'No conclusive RDAP registration record.');
    return [{ ...check, checkedAt: row.fetchedAt }];
  },
});

const dnsReport = z.object({
  tool: z.literal('domain-availability'), target: z.string(), status: z.enum(['ok', 'partial', 'error']),
  fetched_at: stamp.optional(), cached: z.boolean().optional(),
  data: z.object({
    name: z.string(), source: z.enum(['dns', 'dns-only', 'whois', 'rdap']).nullish(),
    verdict: z.enum(['taken', 'available', 'restricted', 'unknown']).nullish(),
    certainty: z.enum(['confirmed', 'likely']).nullish(), reason: z.string().nullish(),
  }),
});

const dnsSuper = defineProvider({
  id: 'dnssuper', name: 'DNS Super', upstream: 'dnssuper', credentials: ['DNSSUPER_API_KEY'],
  batchSize: 1, bulk: false, explicitOnly: true, metered: true, maxRequests: 1,
  rateLimits: [{ units: 'requests', limit: 30, windowMs: 60_000 }, { units: 'requests', limit: 10, windowMs: 1000 }],
  notes: ['One credit per check. Only explicit single-name requests are enabled.'],
  async check([domain]) {
    const params = new URLSearchParams({ domain, fresh: 'true' });
    const response = await request('https://api.dnssuper.com/v1/availability?' + params, {
      headers: { Authorization: 'Bearer ' + process.env.DNSSUPER_API_KEY },
    }, [400], { retry: false });
    const body = JSON.parse(await readText(response));
    if (response.status === 400) {
      return body?.error?.code === 'unsupported_tld'
        ? [result(domain, 'unsupported', 'registrar', 'Unsupported extension at DNS Super.')]
        : [result(domain, 'failed', 'registrar', 'DNS Super rejected the lookup.')];
    }
    const { target, status, fetched_at, cached, data } = dnsReport.parse(body);
    if (normalizeDomain(target) !== domain || status !== 'ok' || (cached && !fetched_at)) return [];
    const evidence = data.source === 'whois' || data.source === 'rdap' ? data.source : 'dns';
    let check = result(data.name, 'unknown', evidence, 'DNS or registry absence cannot establish registrability.');
    if (data.certainty === 'confirmed' && evidence !== 'dns') {
      if (data.verdict === 'taken' && data.reason === 'registered_without_dns') {
        check = result(data.name, 'registered', evidence, 'Registration record found without delegation.');
      } else if (data.verdict === 'restricted') {
        check = result(data.name, data.reason === 'reserved' ? 'reserved' : 'restricted', evidence,
          'DNS Super reported a registry restriction.');
      }
    }
    return [{ ...check, checkedAt: fetched_at, upstream: evidence === 'rdap' ? 'iana-rdap' : 'dnssuper' }];
  },
});

export const providers: SearchProvider[] = [namefi, namefiSearch, domainSense, dnsSuper];
