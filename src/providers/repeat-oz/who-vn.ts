import { z } from 'zod';
import { normalizeDomain, splitDomain } from '../../domain-utils.js';
import { json, text } from '../../http.js';
import { defineProvider, result, type CheckResult } from '../base.js';

const endpoint = 'https://who.com.vn/api/v1/whois';
const view = z.object({
  kind: z.literal('single'), domain: z.string(), fetched_at: z.string().datetime(),
  stale: z.boolean(), cached: z.boolean(), unconfirmed: z.boolean(),
  source: z.enum(['netvn', 'pavietnam', 'tenten', 'rdap', 'port43']).nullable(),
  status: z.enum(['registered', 'available', 'unknown', 'unsupported']),
  error: z.unknown().optional(),
});
const sources = { netvn: 'whois.net.vn', pavietnam: 'pa-vietnam', tenten: 'tenten-direct',
  rdap: 'rdap', port43: 'whois' };

function headers(): Headers {
  const values = new Headers();
  if (process.env.WHO_VN_API_KEY) values.set('Authorization', 'Bearer ' + process.env.WHO_VN_API_KEY);
  return values;
}

function lookup(row: z.infer<typeof view>): CheckResult {
  const status = row.error ? 'failed' : row.stale || row.unconfirmed || row.status === 'available' ?
    'unknown' : row.status;
  const reason = row.stale ? 'Stale record' : row.status === 'available' ?
    'No registration found. Registration eligibility unconfirmed.' : row.cached ? 'Cached lookup' : 'Registration lookup';
  return { ...result(row.domain, status, row.source === 'rdap' ? 'rdap' : 'whois', reason),
    checkedAt: row.fetched_at, upstream: row.source ? sources[row.source] : 'who-vn' };
}

export const whoVn = defineProvider({
  id: 'who-vn', name: 'HVN who.com.vn', upstream: 'who-vn', credentials: [], optional: ['WHO_VN_API_KEY'],
  batchSize: 25, concurrency: 1, rateLimits: [{ units: 'requests', limit: 5, windowMs: 3_600_000 }],
  notes: ['The shared five bulk runs/hour cap applies locally to all requests. Bare labels expand to six popular endings.',
    'Obtain a whois and bulk scoped key for regular automated use.'],
  async suggest(query, tlds, limit) {
    let label: string;
    try { label = splitDomain(query.trim().replace(/\s+/g, '') + '.vn').sld; } catch { return []; }
    const data = await json(endpoint + '?domain=' + label, { headers: headers() });
    if (data?.kind !== 'expand' || data.label !== label || !Array.isArray(data.results)) return [];
    return data.results.flatMap((item: unknown) => {
      const row = view.safeParse(item);
      if (!row.success) return [];
      try {
        const { sld, tld } = splitDomain(row.data.domain);
        return sld === label && tlds.includes(tld) ? [row.data.domain] : [];
      } catch { return []; }
    }).slice(0, limit);
  },
  async check(domains) {
    if (domains.length === 1) {
      const data = await json(endpoint + '?domain=' + domains[0], { headers: headers() });
      const row = view.safeParse(data);
      if (!row.success) throw new Error('Invalid WHOIS response');
      return [lookup(row.data)];
    }
    const auth = headers();
    auth.set('Content-Type', 'application/json');
    const body = await text(endpoint + '/bulk', { method: 'POST', headers: auth, body: JSON.stringify({ domains }) });
    const lines = body.trim().split(/\r?\n/, domains.length + 3).map(line => {
      try { return JSON.parse(line); } catch { throw new Error('Invalid WHOIS record'); }
    });
    const meta = lines.shift();
    if (meta?.type !== 'meta' || !Array.isArray(meta.domains) || lines.pop()?.type !== 'done') {
      throw new Error('Incomplete WHOIS response');
    }
    const rows: CheckResult[] = [];
    for (const item of lines) {
      if (item?.type !== 'row' || !Number.isSafeInteger(item.index)) continue;
      const name = meta.domains[item.index];
      if (typeof name !== 'string' || !domains.includes(name)) continue;
      const row = view.safeParse(item.result);
      let matches = false;
      if (row.success && !item.error && item.input === name) {
        try { matches = normalizeDomain(row.data.domain) === name; } catch { /* Invalid echo */ }
      }
      rows.push(matches && row.success ? lookup(row.data) : result(name, 'failed', 'whois', 'Invalid or failed bulk row'));
    }
    return rows;
  },
});
