import { z } from 'zod';
import { TtlCache } from '../../cache.js';
import { normalizeDomain, splitDomain } from '../../domain-utils.js';
import { json, ProviderError, reportPartial } from '../../http.js';
import { defineProvider, result } from '../base.js';
import { callMcp } from '../mcp/client.js';
import { snapshot } from '../resale/feeds.js';

const dropBase = 'https://consensus-protocol-v4.org/v1/drops/';
const iso = z.string().datetime({ offset: true });
const dropHeaders = () => ({ Authorization: 'Bearer ' + process.env.DROP_RADAR_MCP_API_KEY });
const review = z.object({
  domain: z.string(), registration_status: z.enum(['registered', 'unknown', 'not_found']),
  registration_evidence: z.object({
    source: z.literal('RDAP').nullable(), observed_at: iso.nullable(), freshness: z.string(),
  }),
});
const dropZones = new Set(['com', 'net', 'org', 'info', 'fr', 'nl']);

export const dropRadar = defineProvider({
  id: 'drop-radar', name: 'DropRadar', upstream: 'drop-radar',
  credentials: ['DROP_RADAR_MCP_API_KEY'], metered: true, batchSize: 10, maxRequests: 2,
  notes: ['Candidate reviews use registry RDAP, which may be cached for 15 minutes.',
    'Inventory is an attributed .ee zone-removal sample. Use a niche such as coffee, health or energy.'],
  async check(domains) {
    const candidates = domains.filter(domain => dropZones.has(splitDomain(domain).tld)).map(domain => ({ domain }));
    const results = domains.filter(domain => !dropZones.has(splitDomain(domain).tld))
      .map(domain => result(domain, 'unsupported', 'indexed', 'No DropRadar registry source for this extension.'));
    if (!candidates.length) return results;
    const response = await json(dropBase + 'candidate-review', {
      method: 'POST', headers: { ...dropHeaders(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ candidates }),
    });
    const { rows } = z.object({ ok: z.literal(true), data: z.object({ rows: review.array().max(10) }) }).parse(response).data;
    for (const row of rows) {
      const { source, observed_at, freshness } = row.registration_evidence;
      const known = source && observed_at && freshness === 'fresh' && row.registration_status === 'registered';
      results.push({
        ...result(row.domain, known ? 'registered' : 'unknown',
          source === 'RDAP' ? 'rdap' : 'indexed',
          known ? 'DropRadar registry observation.' : 'No conclusive registry observation at DropRadar.'),
        checkedAt: observed_at ?? undefined,
      });
    }
    return results;
  },
  async resale(query, tlds, limit) {
    if (tlds.length && !tlds.includes('ee')) return [];
    if (query.length > 30) throw new ProviderError('DropRadar niches are limited to 30 characters');
    const params = new URLSearchParams({ niche: query, min_grade: 'ANY', limit: String(Math.min(limit, 100)) });
    const response = await json(dropBase + 'search?' + params, { headers: dropHeaders() });
    const { matches } = z.object({ ok: z.literal(true), data: z.object({
      status: z.enum(['observed', 'sampled_empty', 'no_matches']),
      matches: z.array(z.object({ domain: z.string(), source_observed_at: iso })).max(100),
    }) }).parse(response).data;
    return matches.map(row => ({
      domain: row.domain, kind: 'zone removal', asOf: row.source_observed_at,
      upstream: 'Ando Roots, ee-domains (Estonian Internet Foundation .ee zone, CC BY 4.0)',
    }));
  },
});

const namesterFields = z.object({
  name: z.string(), kind: z.enum(['auction', 'closeout', 'buy_now', 'make_offer', 'pre_release', 'pending_delete']),
  source: z.string().regex(/^[a-z0-9 ._-]{1,64}$/i).nullable(), priceUsd: z.number().nonnegative().finite().nullable(),
  endsAt: iso.nullable(),
});

async function inventory(query: string, tlds: string[], limit: number, view: 'all' | 'deleted') {
  if (query.length > 100) throw new ProviderError('Namester keywords are limited to 100 characters');
  const params = new URLSearchParams({ q: query, view, pageSize: limit <= 25 ? '25' : '50' });
  if (tlds.length) params.set('tld', tlds.join(','));
  const response = await json('https://namester.ai/api/v1/domains?' + params, {
    headers: { Authorization: 'Bearer ' + process.env.NAMESTER_API_KEY },
  });
  const { data } = z.object({ code: z.literal(0), data: z.object({
    items: z.unknown().array().max(50), view: z.literal(view), ignoredFilters: z.string().array(),
  }) }).parse(response);
  if (data.ignoredFilters.length) throw new ProviderError('Namester ignored a requested filter');
  return data.items;
}

export const namester = defineProvider({
  id: 'namester', name: 'Namester.ai', upstream: 'namester', credentials: ['NAMESTER_API_KEY'],
  batchSize: 1, maxRequests: 1, metered: true,
  notes: ['Pro or Max subscription. One page of active listings or suggestions from deletion records.'],
  async suggest(query, tlds, limit) {
    const rows = await inventory(query, tlds, limit, 'deleted');
    return rows.map(row => z.object({ name: z.string() }).parse(row).name).slice(0, limit);
  },
  async resale(query, tlds, limit) {
    const rows = await inventory(query, tlds, limit, 'all');
    return rows.flatMap(item => {
      const parsed = namesterFields.safeParse(item);
      if (!parsed.success) {
        reportPartial('Namester omitted or malformed listing fields');
        return [];
      }
      const row = parsed.data;
      return [{
        domain: row.name, kind: row.kind, upstream: row.source ?? 'namester',
        price: row.priceUsd ?? undefined, currency: 'USD', endsAt: row.endsAt ?? undefined,
      }];
    }).slice(0, limit);
  },
});

// PendingDelete documents a link to each domain's page in its MCP table.
// Match only the published page URL, never visit the link or follow CSV pointers.
function listedNames(data: unknown, keyword: string, tlds: string[], limit: number): string[] {
  const text = typeof data === 'string' ? data : JSON.stringify(data);
  if (!text) throw new ProviderError('Empty PendingDelete reply');
  const links = /(?:^|["(\s])https:\/\/pendingdelete\.net\/domain\/([a-z\d.-]{3,253})(?=["\s)]|$)/gi;
  const names = new Set<string>();
  let found = false;
  for (const match of text.matchAll(links)) {
    try {
      const domain = normalizeDomain(match[1]);
      const { sld, tld } = splitDomain(domain);
      found = true;
      if (sld.includes(keyword) && (!tlds.length || tlds.includes(tld))) names.add(domain);
      if (names.size >= limit) break;
    } catch { /* reject malformed links */ }
  }
  if (!found) reportPartial('No recognized PendingDelete domain links. The result may be empty.');
  return [...names];
}

async function searchDrops(status: 'pending_delete' | 'available', query: string, tlds: string[], limit: number) {
  const keyword = query.toLowerCase().trim().replace(/\s+/g, '');
  if (!/^[a-z0-9-]{1,63}$/.test(keyword)) return [];
  return callMcp({ id: 'pendingdelete', url: 'https://mcp.pendingdelete.net/mcp', tool: 'search_domains' },
    { status, keyword, match: 'contains', limit, ...(tlds.length ? { extensions: tlds } : {}) },
    data => listedNames(data, keyword, tlds, limit));
}

export const pendingDelete = defineProvider({
  id: 'pendingdelete', name: 'PendingDelete.net', upstream: 'pendingdelete', credentials: [],
  optional: ['PENDINGDELETE_FILE'], batchSize: 1,
  notes: ['Remote MCP searches are logged. PENDINGDELETE_FILE switches to a recent local domain list for both operations.'],
  async resale(query, tlds, limit) {
    if (process.env.PENDINGDELETE_FILE) return snapshot('PENDINGDELETE_FILE', 'drop inventory', query, tlds, limit);
    return (await searchDrops('pending_delete', query, tlds, limit)).map(domain => ({ domain, kind: 'pending delete' }));
  },
  async suggest(query, tlds, limit) {
    if (process.env.PENDINGDELETE_FILE) {
      return (await snapshot('PENDINGDELETE_FILE', 'drop inventory', query, tlds, limit)).map(row => row.domain);
    }
    return searchDrops('available', query, tlds, limit);
  },
});

const eeOrigin = 'https://ee-domains.sqroot.eu/lists/';
const eeCache = new TtlCache<{ timestamp: number; domains: string[] }>(60 * 60_000);
const eeDate = async () => Number(z.tuple([z.string().regex(/^\d{10}$/)]).parse(
  await json(eeOrigin + 'last-update.json'))[0]) * 1000;

export const eeDomains = defineProvider({
  id: 'ee-domains', name: 'ee-domains', upstream: 'ee-domains', credentials: [], batchSize: 1,
  notes: ['Ando Roots, https://github.com/anroots/ee-domains, derived from the Estonian Internet Foundation .ee zone.',
    'CC BY 4.0 https://creativecommons.org/licenses/by/4.0/. Filtered and normalized locally. Zone removals do not establish availability.'],
  async resale(query, tlds, limit) {
    if (tlds.length && !tlds.includes('ee')) return [];
    const { timestamp, domains } = await eeCache.getOrLoad('removals', async () => {
      const timestamp = await eeDate();
      const rows = z.string().array().max(25_000).parse(await json(eeOrigin + 'deleted.json'));
      if (timestamp !== await eeDate()) throw new ProviderError('ee-domains updated during download. Try again.');
      const domains = new Set<string>();
      for (const row of rows) {
        try {
          const domain = normalizeDomain(row);
          if (splitDomain(domain).tld === 'ee') domains.add(domain);
        } catch { /* only registrable names in .ee are in scope */ }
      }
      return { timestamp, domains: [...domains] };
    });
    const age = Date.now() - timestamp;
    if (age < 0 || age > 86_400_000) {
      eeCache.delete('removals');
      throw new ProviderError('ee-domains snapshot outside the daily window');
    }
    const asOf = new Date(timestamp).toISOString();
    return domains.filter(domain => domain.includes(query.trim().toLowerCase())).slice(0, limit)
      .map(domain => ({ domain, kind: 'zone removal', asOf }));
  },
});

// The publishers document exports but do not guarantee the layout of bid,
// account or auction fields. Import the exported domain column in isolation.
export const marketFiles = [
  { id: 'maxdom', name: 'Maxdom', env: 'MAXDOM_FILE', kind: 'expired inventory' },
  { id: 'nicsell', name: 'Nicsell', env: 'NICSELL_FILE', kind: 'auction inventory' },
].map(({ id, name, env, kind }) => defineProvider({
  id, name, upstream: id, credentials: [env], batchSize: 1,
  notes: ['Absolute path to the authorized export’s domain column, one name per line, updated within 24 hours.'],
  resale: (query, tlds, limit) => snapshot(env, kind, query, tlds, limit),
}));
