import { z } from 'zod';
import { json, reportPartial } from '../../http.js';
import { normalizeDomain } from '../../domain-utils.js';
import type { Listing, Price } from '../../types.js';
import { defineProvider, money, result } from '../base.js';

async function read(path: 'lookup/bulk' | 'generator/generate' | `zones/${string}/search` | `zones/${string}/expiring`,
  params: Record<string, unknown>) {
  const post = path === 'lookup/bulk' || path === 'generator/generate';
  const query = post ? '' : '?' + new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)]));
  return json(`https://rarist.net/api/public/v1/${path}${query}`, {
    method: post ? 'POST' : 'GET', body: post ? JSON.stringify(params) : undefined,
    headers: { Authorization: `Bearer ${process.env.RARIST_API_KEY}`, 'Content-Type': 'application/json' },
  });
}

function usd(micro: unknown) {
  const number = money(micro);
  return number !== undefined && Number.isSafeInteger(number) ? number / 1_000_000 : undefined;
}

const item = z.object({
  name: z.string(), status: z.enum(['free', 'taken', 'unknown']), source: z.enum(['live', 'db']).optional(),
  premium: z.boolean().optional(), premium_price_micro_usd: z.unknown(),
  offer: z.object({
    min_years: z.number().int().positive().optional(), price_micro_usd: z.unknown(), renew_price_micro_usd: z.unknown(),
  }).nullish(),
});

function price(row: z.infer<typeof item>): Price | undefined {
  const premium = usd(row.premium_price_micro_usd);
  if (row.premium && premium !== undefined) return { currency: 'USD', premium: true, reportedAmount: premium };
  const total = usd(row.offer?.price_micro_usd);
  if (total === undefined) return;
  const years = row.offer?.min_years;
  return {
    currency: 'USD', minimumRegistrationYears: years, totalInitialCost: total, registrationCost: years === 1 ? total : undefined,
    renewalCost: usd(row.offer?.renew_price_micro_usd),
  };
}

function zones(tlds: string[]) {
  if (tlds.length > 3) reportPartial('Rarist checks only the first three zones');
  return tlds.slice(0, 3);
}

export const rarist = defineProvider({
  id: 'rarist', name: 'Rarist', upstream: 'Rarist and partner registrars', credentials: ['RARIST_API_KEY'],
  optional: ['RARIST_SUGGEST_MODE'], metered: true, batchSize: 20, quotes: true, maxRequests: 6,
  rateLimits: [{ units: 'requests', windowMs: 60_000, limit: 40 }, { units: 'requests', windowMs: 3_600_000, limit: 600 }],
  notes: ['Paid service. Suggestions use zone search or RARIST_SUGGEST_MODE=generate. Expiring inventory is a snapshot.'],
  async check(domains) {
    const names = domains.filter(name => name.length <= 80 && !/(^|\.)xn--/.test(name));
    const checks = domains.filter(name => !names.includes(name)).map(name =>
      result(name, 'unsupported', 'registrar', 'Rarist requires ASCII names up to 80 bytes without IDNs'));
    if (!names.length) return checks;
    const response = await read('lookup/bulk', { names });
    const lines = z.array(z.object({ input: z.string(), error: z.string().optional(), items: z.array(item) })).parse(response?.lines);
    for (const line of lines) {
      const name = normalizeDomain(line.input);
      if (!names.includes(name)) continue;
      if (line.error) {
        checks.push(result(name, 'unsupported', 'registrar', 'Rarist cannot check this domain'));
        continue;
      }
      for (const row of line.items) {
        if (normalizeDomain(row.name) !== name) continue;
        if (row.source !== 'live') {
          checks.push(result(name, 'unknown', 'indexed', 'No live registrar response'));
        } else if (row.status === 'free') {
          checks.push(result(name, row.premium ? 'premium' : 'available', 'registry', 'Live registrar lookup', price(row)));
        } else if (row.status === 'taken') {
          checks.push(result(name, 'unavailable', 'registry', 'Live registrar reports taken'));
        } else checks.push(result(name, 'failed', 'registrar', 'No registrar answer'));
      }
    }
    return checks;
  },
  async suggest(query, tlds, limit) {
    const names: string[] = [];
    const generate = process.env.RARIST_SUGGEST_MODE === 'generate';
    if (generate && !/^[a-z]{2,13}( [a-z]{2,13})?$/i.test(query)) return names;
    if (!generate && query.length > 100) return names;
    for (const tld of zones(tlds)) {
      if (generate) {
        const data = await read('generator/generate', { tld, phrase: query, count: limit });
        const rows = z.array(z.object({ label: z.string() })).parse(data.names);
        names.push(...rows.map(row => `${row.label}.${tld}`));
      } else {
        const data = await read(`zones/${tld}/search`, { q: query, limit });
        names.push(...z.array(z.object({ name: z.string() })).parse(data.items).map(row => row.name));
      }
      if (names.length >= limit) break;
    }
    return names.slice(0, limit);
  },
  async resale(query, tlds, limit) {
    const entries: Listing[] = [];
    for (const tld of zones(tlds.length ? tlds : ['com'])) {
      const data = await read(`zones/${tld}/expiring`, { limit: 200, offset: 0 });
      const rows = z.array(z.object({
        name: z.string(), expires_at: z.string().datetime({ offset: true }).optional(),
        checked_at: z.string().datetime({ offset: true }).optional(),
      })).parse(data.items);
      for (const row of rows) {
        if (row.name.toLowerCase().includes(query.toLowerCase())) {
          entries.push({ domain: row.name, kind: 'expiring', endsAt: row.expires_at, asOf: row.checked_at });
        }
      }
      if (entries.length >= limit) break;
    }
    return entries.slice(0, limit);
  },
});
