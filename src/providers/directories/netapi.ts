import { z } from 'zod';
import { json, ProviderError } from '../../http.js';
import { defineProvider, result } from '../base.js';
import { snapshot } from '../resale/feeds.js';

const endpoint = 'https://netapi.com/api-json/';
const credit = 'Derived from NetAPI (https://netapi.com/, CC BY 4.0).';

export const netApi = defineProvider({
  id: 'netapi', name: 'NetAPI', upstream: 'netapi', batchSize: 1,
  credentials: ['NETAPI_TOKEN'], publicSuggest: true, optional: ['NETAPI_DELETED_FILE'],
  rateLimits: [
    { units: 'requests', limit: 6, windowMs: 60_000 },
    { units: 'requests', limit: 50, windowMs: 86_400_000 },
  ],
  notes: ['search-new returns recent registrations. Keyword must be at least 4 characters.',
    'NETAPI_DELETED_FILE selects a licensed local list of recently delisted names. No sale implied.'],
  suggestionCredit: () => 'https://netapi.com/',
  async suggest(query, tlds, limit) {
    if (process.env.NETAPI_DELETED_FILE) {
      const rows = await snapshot('NETAPI_DELETED_FILE', 'removed from index', query, tlds, limit);
      return rows.map(row => row.domain);
    }
    if (query.length < 4) {
      throw new ProviderError('NetAPI search-new requires at least four characters');
    }
    const url = new URL(endpoint);
    url.search = new URLSearchParams({
      method: 'search-new', q: query, limit: String(Math.min(100, limit)), days: '7',
    }).toString();
    if (tlds.length === 1) url.searchParams.set('tld', tlds[0]);
    const data = await json(url);
    const rows = z.object({ results: z.array(z.object({ domain: z.string() })).max(100) }).parse(data);
    return rows.results.map(row => row.domain);
  },
  async check([domain]) {
    const url = new URL(endpoint);
    url.search = new URLSearchParams({ method: 'lookup-domain', domain }).toString();
    const data = await json(url, { headers: { Authorization: 'Bearer ' + process.env.NETAPI_TOKEN } });
    const row = z.object({
      domain: z.string(), found: z.boolean(), registered_on: z.string().date().nullish(),
      whois_checked_on: z.string().date().nullish(),
    }).parse(data);
    const registered = row.found && row.registered_on;
    return [{
      ...result(row.domain, registered ? 'registered' : 'unknown', 'indexed',
        credit + (registered ? ' Registration appears in index.' : 'No conclusive registration record.')),
      checkedAt: row.whois_checked_on ? row.whois_checked_on + 'T00:00:00Z' : undefined,
    }];
  },
});
