import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { normalizeDomain, splitDomain } from '../../domain-utils.js';
import { ProviderError } from '../../http.js';
import type { Listing } from '../../types.js';
import { defineProvider } from '../base.js';

const malformed = () => new ProviderError('Expected AFNIC File A CSV with withdrawal dates');

// File A uses semicolons. Fail closed if quoting, embedded delimiters or newlines
// would shift a column. Only the domain and withdrawal day leave the parser.
function fields(line: string): string[] {
  return line.trim().split(';').map(value => {
    if (/^"[^"]*"$/.test(value)) return value.slice(1, -1);
    if (value.includes('"')) throw malformed();
    return value;
  });
}

export const afnic = defineProvider({
  id: 'afnic-open-data', name: 'Afnic .fr Open Data', upstream: 'afnic',
  credentials: ['AFNIC_FILE_A'], batchSize: 1, concurrency: 1,
  notes: ['Use the absolute path of the extracted A-NomsDeDomaineEnPointFr CSV (UTF-8).',
    'Historical WHOIS withdrawals only. Cite Afnic and the source month when reusing results.'],
  async resale(query, tlds, limit) {
    if (tlds.length && !tlds.some(tld => tld === 'fr' || tld.endsWith('.fr'))) return [];
    const path = process.env.AFNIC_FILE_A;
    if (!path || !isAbsolute(path)) throw malformed();
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await file.stat();
      if (!info.isFile() || info.size < 1 || info.size > 1_500_000_000) throw malformed();
      const input = file.createReadStream({
        encoding: 'utf8', highWaterMark: 1 << 20, end: info.size - 1,
        autoClose: false, signal: AbortSignal.timeout(12_000),
      });
      const needle = query.trim().toLowerCase();
      const records = new Map<string, Listing>();
      let total = 0, nameAt = -1, dayAt = -1;
      function read(line: string) {
        if (!total) {
          const headers = fields(line);
          nameAt = headers.indexOf('Nom de domaine');
          dayAt = headers.indexOf('Date de retrait du WHOIS');
          if (nameAt < 0 || dayAt < 0 || headers.lastIndexOf(headers[nameAt]) !== nameAt ||
              headers.lastIndexOf(headers[dayAt]) !== dayAt) throw malformed();
          total = headers.length;
          return;
        }
        if (!line.toLowerCase().includes(needle)) return;
        const row = fields(line);
        if (row.length !== total || !row[dayAt] || !row[nameAt].toLowerCase().includes(needle)) return;
        const date = /^(\d\d)-(\d\d)-(\d{4})$/.exec(row[dayAt]);
        if (!date) throw malformed();
        const asOf = [date[3], date[2], date[1]].join('-');
        const day = Date.parse(asOf);
        if (!Number.isFinite(day) || day > Date.now() || new Date(day).toISOString().slice(0, 10) !== asOf) throw malformed();
        try {
          const domain = normalizeDomain(row[nameAt]);
          if (!domain.endsWith('.fr') || (tlds.length && !tlds.includes(splitDomain(domain).tld))) return;
          records.set(domain, { domain, kind: 'WHOIS withdrawal', asOf });
        } catch { /* obsolete or malformed historical labels */ }
      }
      let carry = '';
      for await (const chunk of input) {
        const lines = (carry + chunk).split('\n');
        carry = lines.pop()!;
        if (carry.length > 1_048_576) throw malformed();
        for (const line of lines) {
          read(line);
          if (records.size === limit) return [...records.values()];
        }
      }
      if (carry) read(carry);
      return [...records.values()];
    } finally {
      await file.close();
    }
  },
});
