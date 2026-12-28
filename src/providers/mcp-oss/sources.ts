import { z } from 'zod';
import { tokenizeQuery } from '../../domain-utils.js';
import { json, reportPartial } from '../../http.js';
import { defineProvider } from '../base.js';
import { callMcp } from '../mcp/client.js';

export const nymrel = defineProvider({
  id: 'nymrel', name: 'Nymrel', upstream: 'nymrel', batchSize: 1, credentials: [],
  async suggest(keyword_or_concept, requested) {
    const tlds = requested.filter(t => /^[a-z]{2,24}$/.test(t)).slice(0, 6).map(t => '.' + t);
    if (tlds.length !== requested.length) reportPartial('Nymrel accepts six ASCII extensions of 2–24 letters');
    if (!tlds.length) return [];
    return callMcp({ id: 'nymrel', tool: 'nymrel_find_domain', url: 'https://mcp.nymrel.com/mcp' },
      { keyword_or_concept, tlds }, value => {
        const row = z.object({ domain: z.string(), available: z.boolean(), availability_checked: z.boolean() });
        const data = z.object({ suggestions: z.array(row) }).parse(value);
        return data.suggestions.filter(r => !r.availability_checked || r.available).map(r => r.domain);
      });
  },
});

const base = 'https://maximilianfeix.github.io/shortfree/api/v1/';
const supported = new Set('com net de ai io dev app tools co org xyz so to cc tv fm is ly run inc'.split(' '));
const timestamp = z.string().datetime({ offset: true });

function stems(query: string) {
  const words = tokenizeQuery(query);
  const joined = words.join('');
  return [...new Set([joined.slice(0, 3), words.map(word => word[0]).join('').slice(0, 3)])].filter(Boolean);
}

export const shortfree = defineProvider({
  id: 'shortfree', name: 'shortfree', upstream: 'rdap', credentials: [], batchSize: 1, maxRequests: 6,
  notes: ['Daily static 1–3 character index. Dropping names are still registered. No brief or name goes upstream.'],
  async suggest(query, tlds, limit) {
    const labels = stems(query);
    const names: string[] = [];
    const extensions = tlds.filter(tld => supported.has(tld)).slice(0, 6);
    if (tlds.length !== extensions.length) reportPartial('shortfree checks up to six supported extensions');
    for (const tld of extensions) {
      try {
        const data = z.object({ tld: z.literal(tld), updated: timestamp, available: z.array(z.string()) })
          .parse(await json(base + tld + '.json'));
        for (const label of data.available) {
          if (/^[a-z0-9][a-z0-9-]{0,2}$/.test(label) && labels.some(stem => label.startsWith(stem))) {
            names.push(label + '.' + tld);
            if (names.length >= limit) return names;
          }
        }
      } catch { reportPartial('shortfree index unavailable for an extension'); }
    }
    return names;
  },
  async resale(query, tlds, limit) {
    const data = z.object({ updated: timestamp, domains: z.array(z.object({
      domain: z.string(), tld: z.string(), phase: z.enum(['pending_delete', 'redemption']).optional(),
      checked_at: timestamp.optional(),
    })) }).parse(await json(base + 'dropping.json'));
    const labels = stems(query);
    return data.domains.filter(r => (!tlds.length || tlds.includes(r.tld))
      && labels.some(stem => r.domain.startsWith(stem))).slice(0, limit).map(r => ({
      domain: r.domain, asOf: r.checked_at ?? data.updated,
      kind: r.phase === 'pending_delete' ? 'pending delete' : r.phase ?? 'expiring',
    }));
  },
});
