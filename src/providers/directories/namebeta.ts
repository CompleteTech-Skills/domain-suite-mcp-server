import { z } from 'zod';
import { normalizeDomain, splitDomain } from '../../domain-utils.js';
import { json, ProviderError } from '../../http.js';
import { defineProvider, money, result, type CheckResult } from '../base.js';
import { callMcp } from '../mcp/client.js';

const pin = { id: 'namebeta', url: 'https://api.namebeta.com/mcp', tokenEnv: 'NAMEBETA_API_TOKEN' };
const auth = () => ({ Authorization: 'Bearer ' + process.env.NAMEBETA_API_TOKEN });
const availability = z.object({
  domain: z.string(), status: z.enum(['available', 'taken', 'reserved', 'forsale', 'unknown']),
  checked_at: z.string().datetime({ offset: true }),
});
const selection = z.object({
  registrar: z.object({ slug: z.string().max(128).regex(/^[a-z0-9.-]+$/i) }),
  registration: z.string(), renewal: z.string().nullable(),
  promo: z.object({ discount: z.number().int().nonnegative().max(100) }).optional(),
});

// NameBeta describes DNS delegation and WHOIS-based exceptions in the MCP
// reference. An aggregate availability status cannot affirm registrability.
function parseRow(input: unknown): CheckResult[] {
  const error = z.object({ domain: z.string(), error: z.object({
    code: z.enum(['invalid_domain', 'not_registrable']),
  }) }).safeParse(input);
  if (error.success) return [result(error.data.domain, 'unsupported', 'dns', 'NameBeta rejected the domain')];
  const parsed = availability.safeParse(input);
  if (!parsed.success) return [];
  const row = parsed.data;
  const status = { available: 'unknown', taken: 'unavailable', reserved: 'reserved',
    forsale: 'registered', unknown: 'unknown' } as const;
  return [{
    ...result(row.domain, status[row.status], row.status === 'forsale' ? 'indexed' : 'dns',
      'NameBeta reports ' + row.status + ' using delegation and public records.'),
    checkedAt: row.checked_at,
  }];
}

export const nameBeta = defineProvider({
  id: pin.id, name: 'NameBeta', upstream: 'namebeta', credentials: [pin.tokenEnv],
  metered: true, batchSize: 50,
  notes: ['Internal tools only. No redistribution, API proxying or resale of pricing data.'],
  async check(domains) {
    const body = await json('https://api.namebeta.com/v1/domains/availability', {
      method: 'POST', headers: { ...auth(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ domains }),
    });
    return z.object({ results: z.array(z.unknown()).max(50) }).parse(body).results.flatMap(parseRow);
  },
  async estimate(tld) {
    const data = await json('https://api.namebeta.com/v1/tlds/' + encodeURIComponent(tld) + '/prices',
      { headers: auth() });
    const table = z.object({ tld: z.string(), currency: z.string().regex(/^[a-z]{3}$/i),
      prices: z.array(z.unknown()).max(500) }).parse(data);
    if (table.tld.toLowerCase() !== tld) throw new ProviderError('Mismatched price table');
    return table.prices.flatMap(input => {
      const parsed = selection.safeParse(input);
      if (!parsed.success) return [];
      const row = parsed.data;
      const amount = money(row.registration);
      return amount === undefined ? [] : [{
        currency: table.currency, seller: row.registrar.slug, registrationCost: amount,
        renewalCost: money(row.renewal), promotion: row.promo ? row.promo.discount + '% price drop' : undefined,
      }];
    });
  },
  async suggest(query) {
    if (query.length > 64) throw new ProviderError('NameBeta accepts up to 64 characters');
    return callMcp({ ...pin, tool: 'suggest_domains' }, { query }, data =>
      z.object({ query: z.literal(query), results: z.array(z.string()).max(200) }).parse(data).results);
  },
  async resale(query) {
    const exact = /[.。．｡]/.test(query);
    let input: string;
    try {
      input = exact ? normalizeDomain(query) : splitDomain(query + '.com').sld;
    } catch {
      throw new ProviderError('NameBeta listings require a single label or domain');
    }
    return callMcp({ ...pin, tool: 'check_availability' }, { domains: [input] }, data => {
      const rows = z.object({ results: z.array(z.object({
        domain: z.string(), status: z.string(),
      })).max(200) }).parse(data).results;
      return rows.flatMap(row => {
        if (row.status !== 'forsale') return [];
        try {
          const domain = normalizeDomain(row.domain);
          if ((exact ? domain : splitDomain(domain).sld) !== input) return [];
          return [{ domain, kind: 'aftermarket' }];
        } catch { return []; }
      });
    });
  },
});
