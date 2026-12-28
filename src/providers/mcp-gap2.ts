import { z } from 'zod';
import { normalizeDomain, splitDomain, tokenizeQuery } from '../domain-utils.js';
import { ProviderError, readText, request } from '../http.js';
import { defineProvider, result, type SearchProvider } from './base.js';

const registered = z.object({
  domain: z.string(), protocol: z.enum(['rdap', 'whois']),
  snapshot_time: z.string().datetime({ offset: true }),
  created: z.string().datetime({ offset: true }).nullish(),
  registrar: z.string().min(1).nullish(),
});
const day = z.string().date();
const removalFeed = z.object({
  date: day, event: z.literal('removed'), data: z.array(z.unknown()).max(1000),
});
const removedName = z.object({ domain: z.string(), tld: z.string(), zone_date: day });

async function fetchRecord(path: string, allowed: number[] = []) {
  const response = await request('https://api.who.is/v1/domains/' + path, {
    headers: { Authorization: 'Bearer ' + process.env.WHO_IS_API_KEY },
  }, allowed, { retry: false });
  const data: unknown = JSON.parse(await readText(response));
  return { status: response.status, data };
}

// The free lookup may use a month-old record. Keep its observation time,
// never request forced refresh and never send contacts back to the client.
const whoIs = defineProvider({
  id: 'who-is', name: 'Who.is', credentials: ['WHO_IS_API_KEY'], upstream: 'who-is',
  metered: true, explicitOnly: true, bulk: false, batchSize: 1,
  concurrency: 1, maxRequests: 1, minIntervalMs: 1000,
  notes: ['One explicit lookup or one paid page of daily zone removals. No bulk export or resale.',
    'Removed names are suggestions only. Standard lookups can be up to 30 days old.'],
  async check([domain]) {
    const { status, data } = await fetchRecord(domain, [404, 422]);
    if (status !== 200) {
      const problem = z.object({ type: z.string(), status: z.literal(status) }).parse(data);
      if (status === 404 && ['domain_not_available', 'not_found'].includes(problem.type)) {
        return [result(domain, 'unknown', 'indexed', 'No registration record. Availability is inconclusive.')];
      }
      if (status === 422 && problem.type === 'lookup_not_offered') {
        return [result(domain, 'unsupported', 'indexed', 'No public registration lookup for this extension.')];
      }
      throw new ProviderError('Unexpected Who.is lookup response');
    }
    const row = registered.parse(data);
    if (normalizeDomain(row.domain) !== domain || Date.parse(row.snapshot_time) > Date.now()) return [];
    const found = row.created || row.registrar;
    return [{
      ...result(domain, found ? 'registered' : 'unknown', row.protocol,
        found ? 'Who.is registration snapshot. Check its observation date.' : 'Snapshot lacks registration metadata.'),
      upstream: row.protocol === 'rdap' ? 'rdap' : 'whois', checkedAt: row.snapshot_time,
    }];
  },
  async suggest(query, tlds, limit) {
    // A single bounded page, filtered server-side. The API forbids harvesting.
    const terms = tokenizeQuery(query).filter(word => word.length >= 3).slice(0, 5);
    if (!terms.length) return [];
    const params = new URLSearchParams({ limit: String(limit) });
    for (const tld of tlds) params.append('tld', tld);
    for (const word of terms) params.append('contains', word);
    const { data } = await fetchRecord('zones/removed?' + params);
    const feed = removalFeed.parse(data);
    return feed.data.flatMap(value => {
      const parsed = removedName.safeParse(value);
      if (!parsed.success || parsed.data.zone_date !== feed.date) return [];
      try {
        const domain = normalizeDomain(parsed.data.domain);
        return splitDomain(domain).tld === parsed.data.tld ? [domain] : [];
      } catch { return []; }
    });
  },
});

export const providers: SearchProvider[] = [whoIs];
