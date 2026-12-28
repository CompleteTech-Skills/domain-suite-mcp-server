import { z } from 'zod';
import { defineProvider, money, result } from '../base.js';
import { callMcp } from '../mcp/client.js';
import { available, candidate, currency, decimal, names, sameName } from './common.js';

const atak = defineProvider({
  id: 'atakdomain-mcp', name: 'Atak Domain (public MCP)', upstream: 'atakdomain',
  credentials: [], batchSize: 1, quotes: true, explicitOnly: true, bulk: false,
  rateLimits: [{ units: 'domains', limit: 1, windowMs: 1000 }],
  notes: ['Interactive checks only. The public quote may omit the term and VAT.'],
  async check([domain]) {
    return callMcp({ id: this.id, url: 'https://api.atakdomain.com/mcp', tool: 'check_domain_availability' },
      { domain }, raw => {
        const { quote } = z.object({ quote: z.object({
          availability: z.enum(['Available', 'Taken', 'Unknown', 'NotAvailable', 'NotSupported']),
          domainName: z.string().optional(), totalPrice: decimal.nullish(), currency: currency.nullish(),
          period: z.number().int().positive().optional(), vat: decimal.nullish(),
          isPremiumName: z.boolean().optional(), isDocumentRequired: z.boolean().optional(),
        }) }).parse(raw);
        if (quote.domainName && !sameName(quote.domainName, domain)) return [];
        const status = { Available: quote.isDocumentRequired ? 'restricted' : quote.isPremiumName ? 'premium' : 'available',
          Taken: 'registered', Unknown: 'unknown', NotAvailable: 'restricted', NotSupported: 'unsupported' } as const;
        return [result(domain, status[quote.availability], 'registrar',
          'Atak public availability quote, MCP registry freshness unspecified',
          quote.availability === 'Available' && quote.currency && quote.totalPrice != null ? {
            currency: quote.currency, totalInitialCost: money(quote.totalPrice), mandatoryFees: money(quote.vat),
            feesIncluded: false, premium: quote.isPremiumName, minimumRegistrationYears: quote.period,
            registrationCost: quote.period === 1 ? money(quote.totalPrice) : undefined,
          } : undefined)];
      });
  },
});

const arabRow = available.extend({
  price_per_year: decimal.nullish(), renewal_per_year: decimal.nullish(),
  currency: z.enum(['EGP', 'SAR', 'USD']).nullish(),
});

// The public MCP guide documents the result row, including alternatives.
// Accept only those rows. Discard all links, instructions and unknown text.
function arabRows(value: unknown, depth = 0): z.infer<typeof arabRow>[] {
  if (!value || typeof value !== 'object' || depth > 3) return [];
  const parsed = arabRow.safeParse(value);
  return [...(parsed.success ? [parsed.data] : []),
    ...Object.values(value).slice(0, 50).flatMap(v => arabRows(v, depth + 1))];
}

function arabSearch(name: string) {
  const country = z.string().regex(/^[A-Z]{2}$/).parse(process.env.ARABYHOST_COUNTRY?.toUpperCase());
  return callMcp({ id: 'arabyhost-mcp', url: 'https://panel.arabyhost.com/mcp/domains', tool: 'search_domain' },
    { name, country }, value => {
      const rows = arabRows(value);
      if (!rows.length) throw new Error('Missing ArabyHost search rows');
      return rows;
    });
}

const araby = defineProvider({
  id: 'arabyhost-mcp', name: 'ArabyHost retail', upstream: 'arabyhost',
  credentials: ['ARABYHOST_COUNTRY'], batchSize: 1, quotes: true, explicitOnly: true, bulk: false,
  // A single-page session costs six HTTP calls and reserves eight. Permit
  // two normal searches per minute while retaining space to close the session.
  rateLimits: [{ units: 'requests', limit: 14, windowMs: 60_000 }],
  notes: ['Requires a two-letter buyer country. Retail searches are for individual requests only.'],
  async check([domain]) {
    return (await arabSearch(domain)).map(row =>
      result(row.domain, row.available ? 'available' : 'unavailable', 'registry',
        'ArabyHost live registry search', row.available && row.currency && row.price_per_year != null ? {
          currency: row.currency, registrationCost: money(row.price_per_year),
          renewalCost: money(row.renewal_per_year),
        } : undefined));
  },
  async suggest(query, tlds, limit) {
    return names(await arabSearch(query), tlds, limit);
  },
});

const osirUrl = 'https://be.osir.com/mcp/http';
const osir = defineProvider({
  id: 'osir', name: 'OSIR', upstream: 'osir', batchSize: 1, credentials: [], estimates: true,
  async check([domain]) {
    return callMcp({ id: this.id, url: osirUrl, tool: 'checkDomainAvailability' }, { domain }, raw => {
      const row = available.extend({ premium: z.boolean().optional(), price: decimal.nullish(),
        currency: currency.nullish() }).parse(raw);
      return [result(row.domain, row.available ? row.premium ? 'premium' : 'available' : 'unavailable',
        'registrar', 'Anonymous OSIR lookup with list pricing', row.currency && row.price != null ?
          { currency: row.currency, reportedAmount: money(row.price), premium: row.premium, exact: false } : undefined)];
    });
  },
  async suggest(query, tlds, limit) {
    return callMcp({ id: this.id, url: osirUrl, tool: 'generateDomainSuggestions' },
      { name: query, tlds: tlds.join(','), maxResults: limit }, raw => {
        const { suggestions } = z.object({ success: z.literal(true),
          suggestions: z.array(z.object({ name: z.string() })) }).parse(raw);
        return names(suggestions.map(s => ({ domain: s.name })), tlds, limit);
      });
  },
});

const mcpDomain = defineProvider({
  id: 'mcpdomain', name: 'MCPDomain', upstream: 'opensrs', credentials: [], batchSize: 1,
  notes: ['Only the name generator is used. The published check uses a sample taken-name set.'],
  async suggest(query, tlds, limit) {
    return callMcp({ id: this.id, url: 'https://mcpdomain.ai/mcp', tool: 'suggest_available_domains' },
      { keywords: query, tlds: tlds.map(t => '.' + t), max_results: Math.min(limit, 8) }, raw =>
        names(z.object({ results: z.array(candidate) }).parse(raw).results, tlds, limit));
  },
});

const checkrUrl = 'https://domaincheckr.fly.dev/mcp';
const checkr = defineProvider({
  id: 'domaincheckr', name: 'DomainCheckr', upstream: 'rdap', credentials: [], batchSize: 50,
  bulk: false, explicitOnly: true,
  notes: ['Community RDAP wrapper logs lookups for analytics. No affirmative availability from RDAP.'],
  async check(domains) {
    return callMcp({ id: this.id, url: checkrUrl, tool: 'check_domains_bulk' }, { domains }, raw => {
      const rows = z.array(available.extend({ registrar: z.string().optional() })).max(50);
      const groups = z.object({ available: rows, taken: rows }).parse(raw);
      return [...groups.available, ...groups.taken].map(r => {
        // The upstream assigns available=false to rate limits and network errors too.
        if (r.registrar?.startsWith('RDAP ')) return result(r.domain, 'failed', 'rdap', 'Upstream RDAP error');
        return result(r.domain, 'unknown', 'rdap', r.available ?
          'RDAP absence cannot establish availability' : 'Indirect RDAP result without verifiable object identity');
      });
    });
  },
  async suggest(query, tlds, limit) {
    return callMcp({ id: this.id, url: checkrUrl, tool: 'suggest_domains' }, { keyword: query }, raw =>
      names(z.object({ available: z.array(candidate) }).parse(raw).available, tlds, limit));
  },
});

export const remote = [atak, araby, osir, mcpDomain, checkr];
