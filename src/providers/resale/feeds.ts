import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { normalizeDomain, splitDomain } from '../../domain-utils.js';
import { json, ProviderError } from '../../http.js';
import type { Listing } from '../../types.js';
import { defineProvider } from '../base.js';

const DAY = 86_400_000;
const maxFile = 64 * 1024 * 1024;

/** Only read an operator-pinned, recent local snapshot. Never fetch links in a feed.
 * Accept a UTF-8 domain column (one per line or first CSV field) or NameBio DOMAIN:EXPIRES_DATE.
 * No other field, including bidder or seller information, leaves the adapter.
 */
export async function snapshot(variable: string, kind: string, query: string, tlds: string[], limit: number) {
  const path = process.env[variable];
  if (!path || !isAbsolute(path)) throw new ProviderError('Set an absolute path to the licensed inventory file');
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    const age = Date.now() - info.mtimeMs;
    if (!info.isFile() || info.size <= 0 || info.size > maxFile || age < -1000 || age > DAY) {
      throw new ProviderError('Expected a nonempty inventory file up to 64 MiB and at most one day old');
    }
    const asOf = info.mtime.toISOString();
    const needle = query.trim().toLowerCase();
    const timeout = AbortSignal.timeout(8_000);
    const input = file.createReadStream({ encoding: 'utf8', autoClose: false, end: info.size - 1, signal: timeout });
    const matches = new Map<string, Listing>();
    let carry = '';
    const line = (record: string) => {
      const raw = record.trim().split(/[:,\t]/, 1)[0].replace(/^"|"$/g, '');
      if (!raw.toLowerCase().includes(needle)) return;
      let domain: string;
      try { domain = normalizeDomain(raw); } catch { return; }
      if (tlds.length && !tlds.includes(splitDomain(domain).tld)) return;
      matches.set(domain, { domain, kind, asOf });
    };
    for await (const chunk of input) {
      const batch = (carry + chunk).split('\n');
      carry = batch.pop()!;
      if (carry.length > 16_384) throw new ProviderError('Invalid inventory row');
      for (const row of batch) {
        line(row);
        if (matches.size === limit) return [...matches.values()];
      }
    }
    if (carry) line(carry);
    return [...matches.values()];
  } finally {
    await file.close();
  }
}

function fileProvider(id: string, name: string, upstream: string, variable: string, kind: string) {
  return defineProvider({
    id, name, upstream, credentials: [variable], batchSize: 1,
    notes: ['Local authorized snapshot only. Use a domain column no older than one day. asOf is the file mtime.'],
    resale: (query, tlds, limit) => snapshot(variable, kind, query, tlds, limit),
  });
}

const namebio = defineProvider({
  id: 'namebio', name: 'NameBio Verisign Drop Order', upstream: 'verisign',
  credentials: [], optional: ['NAMEBIO_DROP_FILE'], batchSize: 1, maxRequests: 1,
  rateLimits: [{ units: 'requests', windowMs: DAY, limit: 5 }],
  notes: ['.com/.net only. Checks exact names or one label. Set NAMEBIO_DROP_FILE to search the daily report locally instead.'],
  async resale(query, tlds, limit) {
    const extensions = tlds.length ? tlds.filter(tld => ['com', 'net'].includes(tld)) : ['com', 'net'];
    if (!extensions.length) return [];
    if (process.env.NAMEBIO_DROP_FILE) return snapshot('NAMEBIO_DROP_FILE', 'pending delete', query, extensions, limit);
    const labels = query.includes('.') ? [query] : extensions.map(tld => query + '.' + tld);
    const domains = labels.map(normalizeDomain).filter(domain => extensions.includes(splitDomain(domain).tld));
    if (!domains.length) return [];
    const data = await json('https://api.namebio.com/verisign', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(domains),
    });
    if (!Array.isArray(data)) throw new Error('Invalid drop order response');
    return data.flatMap(row => {
      if (!domains.includes(row?.domain) || !Number.isSafeInteger(row.order) || row.order <= 0) return [];
      // The schema doesn't specify the timezone. Don't turn the date into a guessed UTC timestamp.
      if (typeof row.expires_on !== 'string' || !/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(row.expires_on)) return [];
      return [{ domain: row.domain, kind: 'pending delete ' + row.expires_on.slice(0, 10) + ' #' + row.order }];
    }).slice(0, limit);
  },
});

export const feeds = [
  namebio,
  fileProvider('snapnames', 'SnapNames / NameJet', 'snapnames', 'SNAPNAMES_FILE', 'auction inventory'),
  fileProvider('godaddy-inventory', 'GoDaddy Auctions Inventory', 'godaddy', 'GODADDY_INVENTORY_FILE', 'expired or closeout inventory'),
  fileProvider('dropcatch-drops', 'DropCatch Drops', 'dropcatch', 'DROPCATCH_DROP_FILE', 'dropping inventory'),
];
