import { z } from 'zod';
import { normalizeDomain } from '../../domain-utils.js';
import { reportPartial } from '../../http.js';
import { defineProvider, money, result } from '../base.js';
import { callMcp } from '../mcp/client.js';
import { candidates } from '../mcp/names.js';
import { namedCandidates } from './discovery.js';

const name = z.string().min(1).max(254);
const years = z.number().int().min(1).max(10);
const termPrice = z.object({
  amount_minor: z.number().nonnegative().int().safe(), currency: z.string().regex(/^[A-Z]{3}$/),
});
// Preserve the full-term amounts. The wire format uses ISO minor units.
function major(price: z.infer<typeof termPrice>) {
  if (!Intl.supportedValuesOf('currency').includes(price.currency)) return undefined;
  const { maximumFractionDigits } = new Intl.NumberFormat('en', {
    style: 'currency', currency: price.currency,
  }).resolvedOptions();
  return maximumFractionDigits === undefined ? undefined : price.amount_minor / (10 ** maximumFractionDigits);
}
export const just = defineProvider({
  id: 'justdomain', name: 'Just Domain', upstream: 'justdomain', credentials: [], batchSize: 200, quotes: true,
  async check(domains) {
    return callMcp({ id: 'justdomain', tool: 'search_domains', url: 'https://mcp.justdomain.ai/' }, { domains }, data => {
      const rows = z.object({ results: z.array(z.object({
        fqdn: name, available: z.boolean(), premium: z.boolean(), term_years: years,
        price: termPrice.nullable(), renewal_price: termPrice.nullable(),
      })).max(200) }).parse(data).results;
      return rows.map(r => {
        const registration = r.price ? major(r.price) : undefined;
        const renewal = r.renewal_price && r.renewal_price.currency === r.price?.currency ? major(r.renewal_price) : undefined;
        return result(r.fqdn, !r.available ? 'unavailable' : r.premium ? 'restricted' : 'unknown', 'registrar',
          r.premium ? 'Just Domain does not sell premium names' :
            r.available ? 'Registrar reports free. Registry provenance unspecified.' : 'Not offered by Just Domain',
          !r.price || registration === undefined ? undefined : {
            currency: r.price.currency, minimumRegistrationYears: r.term_years,
            totalInitialCost: registration, registrationCost: r.term_years === 1 ? registration : undefined,
            renewalTermCost: renewal, renewalCost: r.term_years === 1 ? renewal : undefined, premium: r.premium,
          });
      });
    });
  },
});

export const airaptr = defineProvider({
  id: 'airaptr', name: 'Raptr Domains', upstream: 'rdap', credentials: [], batchSize: 20, estimates: true,
  notes: ['RDAP check with marked-up Porkbun list pricing. Sharing a naming brief also checks the matching GitHub handle.'],
  async check(domains) {
    return callMcp({ id: 'airaptr', tool: 'check_domain', url: 'https://api.airaptr.com/domains/mcp' }, { domains }, data => {
      const rows = z.object({ results: z.array(z.object({
        domain: name, status: z.enum(['available', 'taken', 'unknown']), years,
        price_usd: z.number().nonnegative().nullable(), renewal_per_year_usd: z.number().nonnegative().nullable(),
        supported: z.boolean(),
      })).max(20) }).parse(data).results;
      return rows.map(r => result(r.domain, r.status === 'taken' ? 'unavailable' : r.supported ? 'unknown' : 'unsupported',
        'rdap', 'Public RDAP status only. No registrar confirmation.',
        r.price_usd !== null && r.supported ? {
          currency: 'USD', totalInitialCost: r.price_usd, registrationCost: r.years === 1 ? r.price_usd : undefined,
          minimumRegistrationYears: r.years, renewalCost: r.renewal_per_year_usd ?? undefined,
          feesIncluded: true, exact: false, note: 'Porkbun catalog plus Raptr markup and per-order charge.',
        } : undefined));
    });
  },
  async suggest(query, tlds, limit) {
    return callMcp({ id: 'airaptr', tool: 'check_names', url: 'https://api.airaptr.com/names/mcp' },
      { names: [query], endings: tlds.slice(0, 5) }, data =>
        z.object({ results: z.array(z.object({ free_domains: z.array(z.object({ domain: name })).max(5) })).max(1) })
          .parse(data).results.flatMap(r => r.free_domains.map(d => d.domain)).slice(0, limit));
  },
});

export const hunt = defineProvider({
  id: 'domain-hunt', name: 'DomainHunt', upstream: 'rdap', credentials: [], batchSize: 1,
  rateLimits: [{ units: 'requests', limit: 10, windowMs: 60_000 }, { units: 'requests', limit: 500, windowMs: 86_400_000 }],
  notes: ['Only generated candidates may be checked upstream. Discards the scoped token.'],
  async suggest(query, tlds, limit) {
    return callMcp({ id: 'domain-hunt', tool: 'generate_domain_names', url: 'https://api.domain-hunt.com/api/mcp' },
      { query: z.string().min(3).max(120).parse(query), tlds: tlds.slice(0, 20) }, data =>
        z.object({ issued: z.array(name).max(500) }).parse(data).issued.slice(0, limit));
  },
});

const marketplace = z.string().regex(/^[a-z0-9._-]{1,50}$/i);
export const details = defineProvider({
  id: 'domaindetails', name: 'DomainDetails', upstream: 'domaindetails', credentials: [], batchSize: 1,
  rateLimits: [{ units: 'requests', limit: 30, windowMs: 60_000 }],
  notes: ['Marketplace coverage for an exact name or one seed plus extension. Public keywords only.'],
  async suggest(query, tlds, limit) {
    const idea = z.string().min(1).max(160).parse(query);
    return callMcp({ id: 'domaindetails', tool: 'domain_generate', url: 'https://mcp.domaindetails.com/mcp' },
      { idea, extensions: tlds.slice(0, 4), limit: Math.min(limit, 10) }, data => namedCandidates(data, limit));
  },
  async resale(query, tlds, limit) {
    const [domain] = candidates(query, tlds, 1);
    if (!domain) return [];
    return callMcp({ id: 'domaindetails', tool: 'marketplace_search', url: 'https://mcp.domaindetails.com/mcp' },
      { domain }, data => {
        const r = z.object({
          domain: name, checkedMarketplaces: z.array(marketplace), unreachableMarketplaces: z.array(marketplace),
          listings: z.array(z.object({
            marketplace, domain: name.optional(), listingType: z.enum(['buy_now', 'make_offer', 'auction']).nullish(),
            currency: z.string().regex(/^[A-Z]{3}$/).nullish(), price: z.unknown().transform(money),
          })).max(32),
        }).parse(data);
        if (normalizeDomain(r.domain) !== domain) throw new Error('Mismatched marketplace response');
        if (r.unreachableMarketplaces.length) reportPartial('Some marketplaces did not answer');
        return r.listings.filter(l => (!l.domain || normalizeDomain(l.domain) === domain) &&
          !r.unreachableMarketplaces.includes(l.marketplace) && r.checkedMarketplaces.includes(l.marketplace))
          .slice(0, limit).map(l => ({
            domain, kind: l.listingType ?? 'listing', price: l.price || undefined, currency: l.currency ?? undefined,
            upstream: l.marketplace,
          }));
      });
  },
});
