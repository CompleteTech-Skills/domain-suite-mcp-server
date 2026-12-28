import { readText, request } from '../../http.js';
import { normalizeDomain, splitDomain } from '../../domain-utils.js';
import { defineProvider } from '../base.js';

const attribution = 'https://freeddomains.com/';

async function list(query: string, tlds: string[], limit: number, dropped: boolean) {
  // Use the published CSV projection, not undocumented JSON paths. Refusals are final.
  const params = new URLSearchParams({ format: 'csv', q: query, qmode: 'contains', pp: '50' });
  if (tlds.length === 1) params.set('suffix', tlds[0]);
  if (dropped) {
    params.set('dropped', '1');
    params.set('avail', 'available');
  }
  const response = await request(attribution + 'api/listings?' + params, {}, [], { retry: false });
  return domainColumn(await readText(response), tlds, limit);
}

function domainColumn(csv: string, tlds: string[], limit: number, needle?: string) {
  const lines = csv.trim().split(/\r?\n/);
  const header = lines.shift()?.split(',').map(value => value.trim().replaceAll('"', '').toLowerCase()) ?? [];
  const column = header.indexOf('domain');
  if (column < 0) throw new Error('Missing domain column');
  const names = new Set<string>();
  for (const line of lines) {
    // Ignore quoted commas in other columns. Never pass descriptions, prices
    // or the rest of the row to a naming or registration tool.
    const fields = Array.from(line.matchAll(/(?:^|,)("(?:[^"]|"")*"|[^",]*)/g), match => match[1]);
    if (fields.length !== header.length) continue;
    try {
      const domain = normalizeDomain(fields[column].replace(/^"|"$/g, ''));
      if (needle && !domain.includes(needle)) continue;
      if (!tlds.length || tlds.includes(splitDomain(domain).tld)) names.add(domain);
    } catch { continue; }
    if (names.size >= limit) break;
  }
  return [...names];
}

export const freedDomains = defineProvider({
  id: 'freeddomains', name: 'FreedDomains', upstream: 'freeddomains',
  credentials: [], batchSize: 1, maxRequests: 1, minIntervalMs: 4000,
  notes: ['Keep the attribution link wherever data is displayed. Scripts can be refused. No raw resale.'],
  suggestionCredit: () => attribution,
  suggest: (query, tlds, limit) => list(query, tlds, limit, true),
  async resale(query, tlds, limit) {
    const names = await list(query, tlds, limit, false);
    return names.map(domain => ({ domain, kind: 'drop list', url: attribution }));
  },
});

async function domainWeightList(query: string, tlds: string[], limit: number, status: 'available' | 'dropping') {
  const params = new URLSearchParams({ status, page_n: '1' });
  if (tlds.length === 1) params.set('tld', tlds[0]);
  const res = await request('https://domainweight.com/api/v1/expiring.csv?' + params, {
    headers: { 'X-API-Key': process.env.DOMAINWEIGHT_API_KEY! },
  });
  return domainColumn(await readText(res), tlds, limit, query.trim().toLowerCase());
}

export const domainWeight = defineProvider({
  id: 'domainweight', name: 'Domain Weight', upstream: 'domainweight',
  credentials: ['DOMAINWEIGHT_API_KEY'], batchSize: 1, metered: true, maxRequests: 1,
  rateLimits: [{ units: 'requests', limit: 600, windowMs: 60_000 }],
  notes: ['Pro CSV. Filters the first 50 results locally by keyword. Status is indexed.'],
  suggest: (query, tlds, limit) => domainWeightList(query, tlds, limit, 'available'),
  async resale(query, tlds, limit) {
    const names = await domainWeightList(query, tlds, limit, 'dropping');
    return names.map(domain => ({ domain, kind: 'drop list' }));
  },
});
