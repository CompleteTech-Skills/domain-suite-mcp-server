import { z } from 'zod';
import { normalizeDomain } from '../../domain-utils.js';
import { json } from '../../http.js';
import { defineProvider, result, type CheckResult } from '../base.js';

const base = 'https://zoneproof.creasework.com/v1/';
const stamp = z.string().datetime({ offset: true });
const source = z.enum(['rdap', 'whois', 'dns']);
const bulkRow = z.object({
  query: z.string(), ok: z.literal(true),
  result: z.object({
    domain: z.object({ domain: z.string() }),
    registered: z.boolean(), source, fetched_at: stamp,
  }),
});

function parseBulk(input: unknown): CheckResult[] {
  const parsed = bulkRow.safeParse(input);
  if (!parsed.success) return [];
  const { query, result: data } = parsed.data;
  try {
    if (normalizeDomain(query) !== normalizeDomain(data.domain.domain)) return [];
  } catch { return []; }
  return [{
    ...result(query, data.registered ? 'registered' : 'unknown', data.source,
      data.registered ? 'ZoneProof found a registration' : 'No registration record. Availability is unconfirmed.'),
    checkedAt: data.fetched_at, upstream: data.source,
  }];
}

export const zoneProof = defineProvider({
  id: 'zoneproof', name: 'ZoneProof', upstream: 'zoneproof',
  credentials: ['ZONEPROOF_KEY'], metered: true, batchSize: 20, maxRequests: 3,
  rateLimits: [{ units: 'requests', windowMs: 1_000, limit: 5 }],
  notes: ['One credit per read. Two or more names in one request require a key with a credit pack.'],
  async check(domains) {
    const headers = { Authorization: 'Bearer ' + process.env.ZONEPROOF_KEY };
    if (domains.length > 1) {
      const data = await json(base + 'bulk', {
        method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ domains }),
      });
      return z.object({ results: z.array(z.unknown()).max(20) }).parse(data).results.flatMap(parseBulk);
    }
    const data = await json(base + 'availability/' + encodeURIComponent(domains[0]), { headers });
    const row = z.object({
      domain: z.string(), status: z.enum(['active', 'inactive']), source,
      available: z.boolean().nullable(), checked_at: stamp,
    }).parse(data);
    const registered = row.status === 'active' && row.available === false;
    return [{
      ...result(row.domain, registered ? 'registered' : 'unknown', row.source,
        registered ? 'ZoneProof reports an active name' : 'ZoneProof cannot affirm registrability'),
      checkedAt: row.checked_at, upstream: row.source,
    }];
  },
});
