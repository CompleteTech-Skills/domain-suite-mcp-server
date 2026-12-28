import { z } from 'zod';
import { normalizeDomain, splitDomain } from '../../domain-utils.js';
import { ProviderError, reportPartial } from '../../http.js';
import type { Price } from '../../types.js';
import { defineProvider, money, result, type CheckResult, type SearchProvider } from '../base.js';
import { callMcp } from '../mcp/client.js';

// Some storefronts document their input and output semantics, but publish no
// stable JSON envelope. Only consume typed fields on a matching, named row.
// Free-form answers, tool instructions, contact details and checkout links
// are never used. Missing or ambiguous checks fail closed in matchChecks.
const list = z.array(z.unknown()).max(1000);
function rows(data: unknown, collection: string) {
  if (Array.isArray(data)) return list.parse(data);
  const body = z.record(z.unknown()).parse(data);
  if (body.error || body.success === false) throw new Error('Unsuccessful storefront response');
  if (body[collection] !== undefined || body.results !== undefined) {
    return list.parse(body[collection] ?? body.results);
  }
  return [body];
}

const priceFields = z.object({
  currency: z.string().regex(/^[A-Z]{3}$/).optional(),
  registration: z.unknown(), renewal: z.unknown(), transfer: z.unknown(), price: z.unknown(),
});
const domainRow = priceFields.extend({
  domain: z.string(),
  available: z.boolean().optional(),
  status: z.enum(['available', 'taken', 'unknown', 'restricted', 'unavailable']).optional(),
});

function price(row: z.infer<typeof priceFields>, currency?: string, annual = true): Price | undefined {
  const denomination = currency ?? row.currency;
  if (!denomination || (row.currency && denomination !== row.currency)) return;
  const amount = money(row.registration ?? row.price);
  if (amount === undefined) return;
  return {
    currency: denomination, ...(annual ? { registrationCost: amount } : { reportedAmount: amount }),
    renewalCost: money(row.renewal), transferCost: money(row.transfer),
  };
}

function availability(data: unknown, currency?: string, registry = false, annual = true): CheckResult[] {
  return rows(data, 'domains').flatMap(item => {
    const parsed = domainRow.safeParse(item);
    if (!parsed.success) return [];
    const { domain, available, status } = parsed.data;
    const evidence = registry ? 'registry' : 'registrar';
    if (status && available !== undefined && (status === 'available') !== available) return [];
    if (status === 'unknown') return [result(domain, 'unknown', evidence, 'No definitive status.')];
    if (status === 'restricted') return [result(domain, 'restricted', evidence, 'Restricted by storefront.')];
    if (available === false || status === 'taken' || status === 'unavailable') {
      return [result(domain, 'unavailable', evidence, 'Storefront reports unavailable.')];
    }
    if (available !== true && status !== 'available') return [];
    return [result(domain, 'available', evidence,
      registry ? 'Live GlobalHostia registry check.' : 'Storefront reports available. Registry freshness unknown.',
      price(parsed.data, currency, annual))];
  });
}

function catalog(data: unknown, tld: string, currency?: string) {
  const schema = priceFields.extend({ tld: z.string() });
  for (const row of rows(data, 'prices')) {
    const entry = schema.safeParse(row);
    if (entry.success && entry.data.tld.toLowerCase().replace(/^\./, '') === tld) {
      return price(entry.data, currency) ?? null;
    }
  }
  return null;
}

const global = { id: 'globalhostia', url: 'https://globalhostia.com/mcp' };
const globalHostia = defineProvider({
  id: global.id, name: 'GlobalHostia', upstream: global.id, credentials: [],
  batchSize: 10, quotes: true, maxRequests: 24,
  rateLimits: [{ units: 'domains', limit: 10, windowMs: 60_000 }],
  notes: ['10 checked names per minute. Suggestions use three keywords and the first requested extension.'],
  check(domains) {
    const single = domains.length === 1;
    return callMcp({ ...global, tool: single ? 'check_domain_availability' : 'bulk_check_availability' },
      { ...(single ? { domain: domains[0] } : { names: domains }), currency: 'USD' },
      value => availability(value, 'USD', true));
  },
  suggest(query, tlds, limit) {
    const keywords = query.trim().split(/\s+/).slice(0, 3).join(' ');
    return callMcp({ ...global, tool: 'suggest_domain_names' },
      { keywords, tld: '.' + (tlds[0] ?? 'com'), limit: Math.min(limit, 15) },
      data => rows(data, 'names').flatMap(item => {
        if (typeof item === 'string') return [item];
        const row = z.object({ domain: z.string() }).safeParse(item);
        return row.success ? [row.data.domain] : [];
      }));
  },
  resale(query, tlds, limit) {
    return callMcp({ ...global, tool: 'search_premium_domains' },
      { keyword: query, ...(tlds.length === 1 ? { tld: '.' + tlds[0] } : {}), limit },
      data => rows(data, 'listings').flatMap(item => {
        const row = z.object({ domain: z.string(), price: z.unknown(), currency: z.literal('USD').optional() })
          .safeParse(item);
        if (!row.success) return [];
        const price = money(row.data.price);
        return [{ domain: row.data.domain, currency: 'USD', price, kind: 'premium listing' }];
      }));
  },
});

const hostamir = { id: 'hostamir', url: 'https://mcp.hostamir.com/mcp' };
const bangladesh = defineProvider({
  id: hostamir.id, name: 'Hostamir', upstream: hostamir.id, credentials: [], batchSize: 5,
  quotes: true, maxRequests: 40, bulk: false,
  notes: ['Batches support one stem with up to five extensions. Prices in BDT.'],
  async check(domains) {
    const groups = new Map<string, string[]>();
    for (const domain of domains) {
      const { sld, tld } = splitDomain(domain);
      groups.set(sld, [...groups.get(sld) ?? [], '.' + tld]);
    }
    const results: CheckResult[] = [];
    for (const [name, extensions] of groups) {
      try {
        const part = await callMcp({ ...hostamir, tool: 'check_domain' }, { name, extensions },
          data => availability(data, 'BDT'));
        for (const row of part) {
          try {
            const { sld, tld } = splitDomain(row.domain);
            if (sld === name && extensions.includes('.' + tld)) results.push(row);
          } catch { /* Ignore malformed or unrelated rows. */ }
        }
      } catch (error) {
        if (!results.length) throw error;
        reportPartial('Hostamir stopped before completing all stems.');
        break;
      }
    }
    return results;
  },
  estimate(tld) {
    return callMcp({ ...hostamir, tool: 'domain_prices' }, { extensions: ['.' + tld] },
      data => catalog(data, tld, 'BDT'));
  },
});

const iz = { id: 'izhost', url: 'https://mcp.izhost.com' };
const izHost = defineProvider({
  id: iz.id, name: 'izHost', upstream: iz.id, credentials: [], batchSize: 1, quotes: true,
  check([domain]) {
    return callMcp({ ...iz, tool: 'check_domain_availability' }, { domain },
      data => availability(data, undefined, false, false));
  },
  estimate(tld) {
    return callMcp({ ...iz, tool: 'get_domain_pricing' }, {}, data => catalog(data, tld));
  },
});

const retail = [
  { id: 'evrohost', name: 'EvroHost', url: 'https://mcp.evrohost.com.ua/mcp' },
  { id: 'tviyhost', name: 'TviyHost', url: 'https://mcp.tviyhost.com.ua/mcp' },
  { id: 'umbhost', name: 'UmbHost', url: 'https://umbhost.net/mcp' },
].map(({ id, name, url }): SearchProvider => {
  const uk = id === 'umbhost';
  return defineProvider({
    id, name, upstream: id, credentials: [], batchSize: 1, quotes: true,
    notes: [uk ? 'GBP excluding VAT.' : 'Annual prices in UAH.'],
    check([domain]) {
      return callMcp({ id, url, tool: uk ? 'check_domain' : 'check_domain_availability' },
        uk ? { domain, currency: 'GBP' } : { domain }, data => availability(data, uk ? 'GBP' : 'UAH'));
    },
  });
});

const tk = defineProvider({
  id: 'tkwebhosts', name: 'TK WebHosts', upstream: 'tkwebhosts', credentials: [], batchSize: 1,
  explicitOnly: true, bulk: false,
  check([domain]) {
    return callMcp({ id: 'tkwebhosts', url: 'https://mcp.tkwebhosts.com/mcp', tool: 'lookup_domain' },
      { domain }, data => {
        const row = z.object({ domain: z.string(), registrar: z.string().trim().min(1),
          expiry: z.string().datetime({ offset: true }) }).safeParse(data);
        if (!row.success || normalizeDomain(row.data.domain) !== domain) return [];
        return [result(domain, 'registered', 'whois', 'Matching WHOIS registration with registrar and expiry.')];
      });
  },
});

const badskyPin = { id: 'badsky', url: 'https://badsky.net/api/mcp' };
// Badsky additionally limits actual check_domains calls, independent of the
// number of names and the HTTP messages used to open and close MCP sessions.
const badskyChecks: number[] = [];
const badsky = defineProvider({
  id: badskyPin.id, name: 'Badsky', upstream: badskyPin.id, credentials: [], batchSize: 20,
  maxRequests: 24, requestsPerBatch: 8,
  rateLimits: [
    { units: 'domains', limit: 40, windowMs: 60_000 },
    { units: 'requests', limit: 16, windowMs: 60_000 },
  ],
  notes: ['DNS hits are indirect. Only explicit available status follows a registry check.'],
  check(domains) {
    const now = Date.now();
    while (badskyChecks.length && badskyChecks[0] <= now - 60_000) badskyChecks.shift();
    if (badskyChecks.length >= 2) {
      throw new ProviderError('Badsky local check quota reached', 429, Math.ceil((badskyChecks[0] + 60_000 - now) / 1000));
    }
    badskyChecks.push(now);
    return callMcp({ ...badskyPin, tool: 'check_domains' }, { domains }, data =>
      rows(data, 'domains').flatMap(item => {
        const row = z.object({ domain: z.string(), status: z.enum(['available', 'taken', 'unknown', 'invalid']) })
          .safeParse(item);
        if (!row.success) return [];
        const { domain, status } = row.data;
        switch (status) {
          case 'available': return [result(domain, 'available', 'registry', 'Badsky registry check.')];
          case 'taken': return [result(domain, 'unavailable', 'dns', 'DNS or registry hit, origin unspecified.')];
          case 'invalid': return [result(domain, 'unsupported', 'registrar', 'Name rejected by Badsky.')];
          case 'unknown': return [result(domain, 'failed', 'registrar', 'Inconclusive upstream lookup.')];
        }
      }));
  },
  estimate(tld) {
    return callMcp({ ...badskyPin, tool: 'domain_prices' }, { zones: [tld], years: 1, limit: 25 }, data =>
      rows(data, 'zones').flatMap(item => {
        const zone = z.object({ zone: z.string(), registrars: z.array(z.unknown()).max(25) }).safeParse(item);
        if (!zone.success || zone.data.zone.replace(/^\./, '') !== tld) return [];
        return zone.data.registrars.flatMap(record => {
          const row = z.object({
            registrar: z.string().regex(/^[\p{L}\p{N} ._-]{1,80}$/u),
            registrationUsd: z.unknown(), renewalUsd: z.unknown(), transferUsd: z.unknown(), totalUsd: z.unknown(),
            promo: z.boolean().optional(), minYears: z.number().int().min(1).optional(),
          }).safeParse(record);
          if (!row.success || money(row.data.registrationUsd) === undefined) return [];
          return [{
            currency: 'USD', seller: row.data.registrar, minimumRegistrationYears: row.data.minYears ?? 1,
            registrationCost: money(row.data.registrationUsd), renewalCost: money(row.data.renewalUsd),
            transferCost: money(row.data.transferUsd), totalInitialCost: money(row.data.totalUsd),
            promotion: row.data.promo ? 'Promotional registration rate.' : undefined,
          }];
        });
      }));
  },
});

export const storefronts = [globalHostia, bangladesh, izHost, ...retail, tk, badsky];
