import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { normalizeDomain } from '../../domain-utils.js';
import { json } from '../../http.js';
import { defineProvider, money, result, type CheckResult } from '../base.js';
import { candidates } from './names.js';

// The operator's MCP wraps these same reads. REST also exposes native batches
// of 20 operations and reports a separate HTTP status for each operation.
const envelope = z.object({
  results: z.array(z.object({
    id: z.string(), op: z.string().nullable(), status: z.number().int(), body: z.unknown(),
  })).max(20),
});

async function batch(operations: { id: string; op: string; params: Record<string, string> }[]) {
  const response = await json('https://name.ai/api/batch', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() },
    body: JSON.stringify({ operations }),
  });
  return envelope.parse(response).results;
}

const row = z.object({
  kind: z.literal('row'), domain: z.string(), available: z.boolean().nullable(),
  listing: z.object({}).nullish(), cached: z.boolean().optional(),
});
async function search(domains: string[]) {
  const replies = await batch(domains.map((q, i) => ({ id: String(i), op: 'search_domain', params: { q } })));
  return replies.flatMap(reply => {
    if (reply.op !== 'search_domain' || reply.status !== 200 || !/^\d+$/.test(reply.id)) return [];
    const primary = domains[Number(reply.id)];
    if (!primary) return [];
    const body = z.object({ records: z.array(z.unknown()).max(200) }).safeParse(reply.body);
    if (!body.success) return [];
    return body.data.records.flatMap(record => {
      const parsed = row.safeParse(record);
      if (!parsed.success) return [];
      try {
        return [{ ...parsed.data, domain: normalizeDomain(parsed.data.domain), primary }];
      } catch {
        return [];
      }
    });
  });
}

const catalogPrice = z.object({
  tld: z.string(), op: z.string(),
  priceCents: z.number().int().nonnegative().safe().nullable(),
});
const market = z.object({
  items: z.array(z.object({
    domain: z.string(), approved: z.boolean().optional(), marketplace_visible: z.boolean().optional(),
    price: z.object({ bin: z.number().nullable(), currency: z.literal('USD') }).nullish(),
  })).max(200),
});

export const nameAi = defineProvider({
  id: 'name-ai', name: 'Name.ai', upstream: 'name-ai', credentials: [], optional: ['NAMEAI_PRICING_TOKEN'],
  batchSize: 20, rateLimits: [
    { units: 'domains', limit: 60, windowMs: 60_000 },
    // A catalog request contains three separate pricing operations.
    { units: 'requests', limit: 40, windowMs: 60_000 },
  ],
  notes: ['Free public search and TLD catalog. Marketplace prices require OAuth pricing:read.'],
  async check(domains): Promise<CheckResult[]> {
    const found = await search(domains);
    // The service returns alternate TLDs inside each primary answer. Never
    // attribute an alternate result to another operation in the same batch.
    return found.filter(r => r.domain === r.primary).map(r => {
      if (r.listing) return result(r.domain, 'unavailable', 'indexed', 'Marketplace listing observed.');
      const evidence = r.cached ? 'indexed' : 'registrar';
      if (r.available === false) return result(r.domain, 'unavailable', evidence, 'Reported unavailable.');
      return result(r.domain, 'unknown', evidence, r.available ?
        'Reported available. Registry freshness unspecified.' : 'No definite answer.');
    });
  },
  async suggest(query, tlds, limit) {
    const seed = candidates(query, tlds, 1);
    if (!seed.length) return [];
    return (await search(seed)).filter(r => r.available !== false && !r.listing).map(r => r.domain).slice(0, limit);
  },
  async estimate(tld) {
    const replies = await batch([
      ...['register', 'renew', 'transfer'].map(op => ({ id: op, op: 'tld_registration_price', params: { tld, op } })),
      { id: 'requirements', op: 'tld_requirements', params: { tld } },
    ]);
    const prices = new Map<string, number>();
    let minimumRegistrationYears: number | undefined;
    for (const reply of replies) {
      if (reply.status !== 200) continue;
      if (reply.op === 'tld_requirements') {
        const meta = z.object({ tld: z.literal(tld), minYears: z.number().int().positive(), stale: z.literal(false) })
          .safeParse(reply.body);
        if (meta.success) minimumRegistrationYears = meta.data.minYears;
      } else if (reply.op === 'tld_registration_price') {
        const price = catalogPrice.safeParse(reply.body);
        if (price.success && price.data.op === reply.id && price.data.tld === tld && price.data.priceCents !== null) {
          prices.set(reply.id, price.data.priceCents / 100);
        }
      }
    }
    if (!prices.size) return null;
    return {
      currency: 'USD', minimumRegistrationYears, reportedAmount: prices.get('register'),
      registrationCost: minimumRegistrationYears === 1 ? prices.get('register') : undefined,
      renewalCost: prices.get('renew'), transferCost: prices.get('transfer'),
      note: 'Catalog price converted from USD cents. Individual eligibility and premium rates may differ.',
    };
  },
  async resale(query, tlds, limit) {
    const params = new URLSearchParams({ q: query, limit: String(Math.min(limit, 200)) });
    if (tlds.length === 1) params.set('tld', tlds[0]);
    const token = process.env.NAMEAI_PRICING_TOKEN?.trim();
    const data = await json('https://name.ai/api/market/listings?' + params, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    return market.parse(data).items
      .filter(r => r.approved !== false && r.marketplace_visible !== false)
      .map(r => ({ domain: r.domain, price: money(r.price?.bin), currency: 'USD', kind: 'buy now' }));
  },
});
