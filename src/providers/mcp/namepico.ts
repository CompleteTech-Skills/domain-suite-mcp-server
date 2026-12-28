import { z } from 'zod';
import { tokenizeQuery } from '../../domain-utils.js';
import { fresh } from '../../evidence.js';
import { json, reportPartial } from '../../http.js';
import { defineProvider, result, type CheckResult } from '../base.js';
import type { Price } from '../../types.js';

const amount = z.number().nonnegative().finite();
const stamp = z.string().datetime({ offset: true });
const price = z.object({
  state: z.enum(['standard', 'premium']),
  source: z.string().regex(/^[a-z\d][a-z\d .-]{0,63}$/i).optional(),
  currency: z.literal('USD'), register: amount, renew: amount.optional(),
  checkedAt: stamp.optional(), quoteType: z.enum(['live', 'cached']).optional(),
  taxIncluded: z.boolean().nullish(),
});
const suffix = z.object({ register: amount, renew: amount.optional() });
const screen = z.object({
  domain: z.string(), source: z.string(),
  status: z.enum(['available', 'registered', 'reserved', 'unknown']),
  error: z.string().nullish(), checkedAt: stamp.optional(),
  price: z.unknown(), suffixPrice: z.unknown(),
});
const batch = z.object({ checkedAt: stamp.optional(), results: z.array(z.unknown()).max(10) });
const blends = z.object({
  candidates: z.array(z.object({ name: z.string().regex(/^[a-z\d]{1,63}$/i), strategy: z.literal('overlap') })).max(200),
});

function readPrice(row: z.infer<typeof screen>): Price | undefined {
  const offer = price.safeParse(row.price);
  if (offer.success && row.status === 'available') {
    const p = offer.data;
    return {
      seller: p.source, currency: p.currency, reportedAmount: p.register, renewalCost: p.renew,
      exact: p.quoteType === 'live' && !!p.checkedAt && fresh(p.checkedAt),
      premium: p.state === 'premium',
      note: ['Domain-specific price. Registration term unspecified.',
        p.quoteType === 'cached' ? 'Cached by NamePico.' : '',
        p.taxIncluded == null ? '' : p.taxIncluded ? 'Includes tax.' : 'Excludes tax.',
      ].filter(Boolean).join(' '),
    };
  }
  const estimate = suffix.safeParse(row.suffixPrice);
  if (estimate.success) return {
    currency: 'UNKNOWN', reportedAmount: estimate.data.register, renewalCost: estimate.data.renew, exact: false,
    note: 'Standard suffix price only. Currency and term unspecified.',
  };
}

function post(operation: 'domains/check' | 'names/overlap', body: object) {
  return json('https://namepico.com/api/v1/' + operation, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
}

export const namepico = defineProvider({
  id: 'namepico', name: 'NamePico', upstream: 'namepico', credentials: [],
  // The unpriced endpoint accepts 60 names, but price verification accepts 10.
  batchSize: 10, quotes: true, estimates: true, concurrency: 1,
  rateLimits: [{ units: 'requests', limit: 8, windowMs: 60_000 }, { units: 'domains', limit: 300, windowMs: 3_600_000 }],
  notes: ['RDAP screening and optional per-domain prices. Naming requires at least two overlapping word roots.'],
  async check(domains): Promise<CheckResult[]> {
    const data = batch.parse(await post('domains/check', { domains, include_price: true }));
    return data.results.flatMap(raw => {
      const parsed = screen.safeParse(raw);
      if (!parsed.success) {
        reportPartial('Invalid NamePico record.');
        return [];
      }
      const row = parsed.data;
      const source = row.source.toLowerCase();
      const evidence = source === 'rdap' || source === 'dns' ? source : 'indexed';
      const status = row.error ? 'failed' : row.status === 'available' ? 'unknown' : row.status;
      return [{
        ...result(row.domain, status, evidence,
          row.error ? 'NamePico could not check this name.' : 'Public screening only. Verify eligibility with a registrar.',
          row.error ? undefined : readPrice(row)),
        checkedAt: row.checkedAt ?? data.checkedAt,
      }];
    });
  },
  async suggest(query, tlds, limit) {
    const roots = tokenizeQuery(query).slice(0, 8);
    if (roots.length < 2) return [];
    const data = blends.parse(await post('names/overlap', { roots, max_results: Math.min(limit, 200) }));
    return data.candidates.flatMap(c => tlds.map(tld => c.name + '.' + tld)).slice(0, limit);
  },
});
