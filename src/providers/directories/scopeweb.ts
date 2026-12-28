import { z } from 'zod';
import { normalizeDomain } from '../../domain-utils.js';
import { json, ProviderError, reportPartial } from '../../http.js';
import { defineProvider, result, type CheckResult } from '../base.js';

const base = 'https://api.scopeweb.io/';
const rows = z.object({ results: z.array(z.unknown()).max(10) });
const candidate = z.object({
  domain: z.string(), classification: z.string().optional(), registered: z.boolean().nullish(),
  last_verified_at: z.string().datetime({ offset: true }).nullish(),
  tld_base_price_usd: z.number().nonnegative().nullish(),
});
const price = z.object({
  domain: z.string(), quotable: z.literal(true), total_cents: z.number().int().nonnegative(),
  renewal_cents: z.number().int().nonnegative().nullish(),
  quote_expires_at: z.string().datetime({ offset: true }).optional(),
  currency: z.string().regex(/^[A-Z]{3}$/).optional(),
});

function submit(operation: 'browse' | 'scan/live' | 'quote', input: object) {
  const headers = new Headers({ 'Content-Type': 'application/json' });
  if (process.env.SCOPEWEB_API_TOKEN) headers.set('Authorization', 'Bearer ' + process.env.SCOPEWEB_API_TOKEN);
  return json(base + operation, { method: 'POST', headers, body: JSON.stringify(input) });
}

function readRow(data: unknown): CheckResult[] {
  const parsed = candidate.safeParse(data);
  if (!parsed.success) return [];
  const row = parsed.data;
  const registered = row.classification === 'registered' || row.registered === true;
  const missing = row.classification === 'unregistered' || row.registered === false;
  if (registered && missing) return [];
  return [{
    ...result(row.domain, registered ? 'registered' : 'unknown', 'rdap',
      registered ? 'Scopeweb found an RDAP registration' : 'RDAP cannot confirm availability.',
      !registered && row.tld_base_price_usd != null ? {
        exact: false, currency: 'USD', reportedAmount: row.tld_base_price_usd, note: 'Standard TLD rate.',
      } : undefined),
    checkedAt: row.last_verified_at ?? undefined,
  }];
}

export const scopeweb = defineProvider({
  id: 'scopeweb', name: 'Scopeweb', upstream: 'rdap',
  credentials: [], optional: ['SCOPEWEB_API_TOKEN'], batchSize: 3, quotes: true, estimates: true, bulk: false,
  rateLimits: [{ units: 'requests', limit: 10, windowMs: 86_400_000 }],
  notes: ['Quotes only on individual lookups. Uses the anonymous scan ceiling even with a bearer token.'],
  async check(domains) {
    const response = rows.parse(await submit('scan/live', { domains }));
    const checks = response.results.flatMap(readRow);
    if (domains.length !== 1 || checks.length !== 1 || checks[0].status !== 'unknown') return checks;
    const domain = domains[0];
    if (normalizeDomain(checks[0].domain) !== domain) return checks;
    try {
      const reply = await submit('quote', { domain });
      if (z.object({ quotable: z.literal(false) }).safeParse(reply).success) return checks;
      const row = price.parse(reply);
      if (normalizeDomain(row.domain) !== domain || row.quote_expires_at && Date.parse(row.quote_expires_at) <= Date.now()) {
        throw new ProviderError('Quote mismatch or expired');
      }
      checks[0].quote = {
        currency: row.currency ?? 'UNKNOWN', totalInitialCost: row.total_cents / 100,
        renewalTermCost: row.renewal_cents == null ? undefined : row.renewal_cents / 100,
        exact: true, seller: 'Scopeweb', note: 'Term price through Tucows. Minimum term unspecified.',
      };
    } catch { reportPartial('Scopeweb quote unavailable'); }
    return checks;
  },
  async suggest(query, tlds, limit) {
    const response = rows.parse(await submit('browse', { query, tlds, limit: Math.min(10, limit) }));
    return response.results.flatMap(entry => {
      const parsed = candidate.safeParse(entry);
      return parsed.success ? [parsed.data.domain] : [];
    });
  },
});
