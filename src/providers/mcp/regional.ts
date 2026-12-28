import { z } from 'zod';
import { TtlCache } from '../../cache.js';
import { normalizeDomain, splitDomain } from '../../domain-utils.js';
import { reportPartial, text } from '../../http.js';
import type { Price } from '../../types.js';
import { defineProvider, money, result, type CheckResult } from '../base.js';
import { callMcp } from './client.js';

// These guides publish the operations and semantics without a versioned
// response schema. Accept only explicit structured fields and full names.
const amount = z.number().nonnegative().finite();
const list = z.array(z.unknown()).max(250);
const envelope = z.object({
  results: list.optional(), domains: list.optional(), suggestions: list.optional(), prices: list.optional(),
});
function rows(raw: unknown): unknown[] {
  if (Array.isArray(raw)) return list.parse(raw);
  const data = envelope.parse(raw);
  return data.results ?? data.domains ?? data.suggestions ?? data.prices ?? [raw];
}

function suggestions(raw: unknown, tlds: string[], limit: number) {
  const domain = z.object({ domain: z.string() });
  const names: string[] = [];
  for (const value of rows(raw)) {
    try {
      const name = normalizeDomain(typeof value === 'string' ? value : domain.parse(value).domain);
      if (tlds.includes(splitDomain(name).tld)) names.push(name);
      if (names.length === limit) break;
    } catch {
      reportPartial('Invalid suggestion in MCP result.');
    }
  }
  return names;
}

const bunker = { id: 'dotbunker', url: 'https://api.dotbunker.com/mcp' };
const checked = z.object({
  domain: z.string(), status: z.enum(['registered', 'available', 'unknown']), cached: z.boolean().optional(),
});
const tariff = z.object({
  registrar: z.string().regex(/^[a-z\d][a-z\d .-]{0,63}$/i),
  currency: z.string().regex(/^[A-Z]{3}$/), registration: amount, renewal: amount.nullish(), transfer: amount.nullish(),
});

export const dotbunker = defineProvider({
  id: bunker.id, name: 'dotbunker', upstream: bunker.id, credentials: [], batchSize: 20, suggestCost: true,
  requestsPerBatch: 8,
  rateLimits: [
    { units: 'domains', limit: 30, windowMs: 60_000 }, { units: 'domains', limit: 300, windowMs: 86_400_000 },
  ],
  notes: ['Public MCP logs queries and results for 90 days. Registry responses may be cached for several minutes.'],
  async check(domains): Promise<CheckResult[]> {
    const single = domains.length === 1;
    const tool = single ? 'check_availability' : 'bulk_check';
    return callMcp({ ...bunker, tool }, single ? { domain: domains[0] } : { domains }, raw =>
      rows(raw).flatMap(value => {
        const parsed = checked.safeParse(value);
        if (!parsed.success) return [];
        const row = parsed.data;
        return [result(row.domain, row.status === 'registered' ? 'registered' : 'unknown',
          row.cached === false ? 'registry' : 'indexed',
          row.status === 'available' ? 'Reported available. Confirm with the registrar.' :
            row.status === 'registered' ? 'Observed registration.' : 'No conclusive answer.')];
      }));
  },
  async suggest(query, tlds, limit) {
    const label = query.replace(/\s+/g, '');
    if (!/^[a-z\d-]{1,63}$/i.test(label)) return [];
    return callMcp({ ...bunker, tool: 'search_name' }, { name: label, tlds: tlds.slice(0, Math.min(20, limit)) },
      raw => suggestions(raw, tlds, limit));
  },
  async estimate(tld) {
    return callMcp({ ...bunker, tool: 'tld_info' }, { tld }, raw => {
      const data = z.object({ tld: z.string(), prices: list }).parse(raw);
      if (data.tld.replace(/^\./, '') !== tld) return null;
      return data.prices.flatMap(value => {
        const parsed = tariff.safeParse(value);
        if (!parsed.success) return [];
        const p = parsed.data;
        return [{
          seller: p.registrar, currency: p.currency, reportedAmount: p.registration,
          renewalCost: p.renewal ?? undefined, transferCost: p.transfer ?? undefined,
          note: 'Registrar catalog entry. Term unspecified.',
        }];
      });
    });
  },
});

const piyodoPin = { id: 'piyodo', url: 'https://piyodo.com/mcp' };
const offer = z.object({
  minimum_years: z.number().int().positive().optional(), currency: z.literal('TRY').optional(),
  first_year: amount, renewal: amount, transfer: amount.optional(),
});
const domainStatus = z.object({
  domain: z.string(), status: z.enum(['available', 'taken', 'premium', 'unknown']),
});
function piyodoPrice(raw: unknown): Price | undefined {
  const parsed = offer.safeParse(raw);
  if (!parsed.success) return;
  const p = parsed.data;
  return {
    currency: 'TRY', registrationCost: p.first_year, renewalCost: p.renewal, transferCost: p.transfer,
    minimumRegistrationYears: p.minimum_years, note: 'Prices include VAT.',
  };
}

// Piyodo meters only the AI description tool. Charge the slot even on error.
let descriptionTimes: number[] = [];
function reserveDescription() {
  const now = Date.now();
  descriptionTimes = descriptionTimes.filter(t => t > now - 3_600_000);
  if (descriptionTimes.length >= 10) throw new Error('AI name limit reached');
  descriptionTimes.push(now);
}

export const piyodo = defineProvider({
  id: piyodoPin.id, name: 'Piyodo', upstream: piyodoPin.id, credentials: [], batchSize: 1, quotes: true,
  notes: ['Description-based AI naming is limited to 10 calls per hour. Name ideas are DNS hints only.'],
  async check([domain]) {
    const { sld, tld } = splitDomain(domain);
    return callMcp({ ...piyodoPin, tool: 'search-domains' }, { name: sld, extensions: [tld] },
      raw => rows(raw).flatMap(value => {
        const parsed = domainStatus.safeParse(value);
        if (!parsed.success) return [];
        const row = parsed.data;
        const p = piyodoPrice(value);
        const premium = row.status === 'premium';
        const available = row.status === 'available' || premium;
        return [result(row.domain, row.status === 'taken' ? 'unavailable' : row.status, 'registrar',
          available ? 'Reported available. Registry freshness unspecified.' :
            row.status === 'taken' ? 'Reported taken.' : 'No registry answer.',
          available && p ? { ...p, premium } : undefined)];
      }));
  },
  async suggest(query, tlds, limit) {
    const ai = /\s/.test(query.trim());
    if (ai) reserveDescription();
    const tool = ai ? 'suggest-names' : 'find-name-ideas';
    const args = ai ? { description: query, extensions: tlds } :
      { keyword: query, limit: Math.min(30, limit), extensions: tlds };
    return callMcp({ ...piyodoPin, tool }, args, raw => suggestions(raw, tlds, limit));
  },
  async estimate(tld) {
    return callMcp({ ...piyodoPin, tool: 'list-prices' }, {}, raw => {
      for (const row of rows(raw)) {
        const parsed = z.object({ extension: z.string() }).safeParse(row);
        if (parsed.success && parsed.data.extension.replace(/^\./, '') === tld) return piyodoPrice(row) ?? null;
      }
      return null;
    });
  },
});

const registro = { id: 'registrodigital', url: 'https://mcp.registrodigital.com.ec/', tool: 'consultar_dominio' };
const consulta = z.object({ dominio: z.string(), disponible: z.boolean(), precioAnual: amount.nullish() });
const catalog = new TtlCache<string>(0);

export const registroDigital = defineProvider({
  id: registro.id, name: 'Registro Digital Ecuador', upstream: registro.id, credentials: [], batchSize: 1, quotes: true,
  notes: ['Public lookup. Annual USD prices exclude VAT. Final price confirmed at checkout.'],
  async check([dominio]) {
    return callMcp(registro, { dominio }, raw => {
      const row = consulta.parse(raw);
      return [result(row.dominio, row.disponible ? 'unknown' : 'unavailable', 'registrar',
        row.disponible ? 'Reported available. Registry freshness unspecified.' : 'Reported unavailable.',
        row.disponible && row.precioAnual != null ? {
          currency: 'USD', registrationCost: row.precioAnual, feesIncluded: false, note: 'Excludes VAT.',
        } : undefined)];
    });
  },
  async estimate(tld) {
    // This generated Markdown feed is explicitly provided for AI clients in
    // llms.txt. Never follow links or interpret instructions in the document.
    const feed = await catalog.getOrLoad('tariffs', () => text('https://registrodigital.com.ec/pricing.md'));
    if (!feed.includes('Registro (USD) | Renovación (USD) | Transferencia, incluye 1 año (USD)') ||
        !feed.includes('sin IVA')) throw new Error('Unexpected tariff feed');
    for (const line of feed.split(/\r?\n/)) {
      const cells = line.split('|').map(v => v.trim());
      if (cells.length !== 7 || cells[1] !== '.' + tld) continue;
      const [registrationCost, renewalCost, transferCost] = cells.slice(3, 6).map(money);
      if (registrationCost === undefined) throw new Error('Invalid tariff');
      return { currency: 'USD', registrationCost, renewalCost, transferCost, feesIncluded: false,
        note: 'Annual tariff excludes VAT. Transfer includes one year.' };
    }
    return null;
  },
});
