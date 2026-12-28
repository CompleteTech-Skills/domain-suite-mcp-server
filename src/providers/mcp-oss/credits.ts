import { z } from 'zod';
import { normalizeDomain, splitDomain, tokenizeQuery } from '../../domain-utils.js';
import { json, reportPartial } from '../../http.js';
import { defineProvider, money, result, type CheckResult } from '../base.js';

const date = z.string().datetime({ offset: true });
const name = z.string().min(3).max(254);
const bearer = (key: string) => ({ Authorization: 'Bearer ' + key });
const post = (body: object, key?: string): RequestInit => ({
  method: 'POST', headers: { 'Content-Type': 'application/json', ...(key && bearer(key)) },
  body: JSON.stringify(body),
});

const grabRow = z.object({
  domain: name, available: z.boolean().nullable(), confidence: z.enum(['high', 'medium', 'low']),
  source: z.enum(['cache', 'bloom', 'dns', 'rdap', 'whois', 'registry']),
  checked_at: date, for_sale: z.boolean().nullish(),
});

async function grab(domains: string[]) {
  const data = await json('https://api.canyougrab.it/api/check/bulk', post({ domains }, process.env.CANYOUGRAB_API_KEY!));
  return z.array(z.unknown()).parse(data?.results).flatMap(item => {
    const parsed = grabRow.safeParse(item);
    return parsed.success ? [parsed.data] : [];
  });
}

export const canyougrab = defineProvider({
  id: 'canyougrab', name: 'CanYouGrab', upstream: 'canyougrab',
  credentials: ['CANYOUGRAB_API_KEY'], metered: true, batchSize: 30, maxRequests: 2,
  rateLimits: [{ units: 'requests', limit: 30, windowMs: 60_000 }],
  notes: ['Uses account lookups. The resale indicator is inferred from nameservers, not a verified listing.'],
  async check(domains) {
    return (await grab(domains)).map(row => {
      const evidence = row.source === 'rdap' || row.source === 'whois' || row.source === 'dns' ? row.source :
        row.source === 'registry' ? 'registrar' : 'indexed';
      const status = row.source === 'registry' ? 'restricted' :
        row.available === false && row.confidence === 'high' &&
        (evidence === 'rdap' || evidence === 'whois') ? 'registered' : 'unknown';
      return { ...result(row.domain, status, evidence,
        status === 'restricted' ? 'Closed brand extension' : 'CanYouGrab observation via ' + row.source),
        checkedAt: row.checked_at };
    });
  },
  async resale(query, tlds) {
    const domain = normalizeDomain(query);
    if (tlds.length && !tlds.includes(splitDomain(domain).tld)) return [];
    const rows = await grab([domain]);
    if (rows.length !== 1 || normalizeDomain(rows[0].domain) !== domain) throw new Error('Missing listing status');
    return rows[0].for_sale === true && rows[0].available === false
      ? [{ domain, kind: 'Marketplace nameserver signal', asOf: rows[0].checked_at }] : [];
  },
});

const veeApi = 'https://api.vee3.io/v1/domains/';
const tokens = z.number().int().nonnegative().safe();
export const vee3 = defineProvider({
  id: 'vee3', name: 'Vee3', upstream: 'namecheap', credentials: ['VEE3_API_KEY'],
  metered: true, maxRequests: 2, batchSize: 10, quotes: true,
  notes: ['Five tokens per read. One-name checks include a one-year quote denominated in Vee3 tokens.'],
  async check(domains) {
    const init = { headers: bearer(process.env.VEE3_API_KEY!) };
    if (domains.length > 1) {
      const params = new URLSearchParams();
      for (const domain of domains) params.append('domains', domain);
      const data = await json(veeApi + 'availability?' + params, init);
      return Object.entries(z.record(z.boolean()).parse(data)).map(([domain, available]) =>
        result(domain, available ? 'unknown' : 'unavailable', 'registrar',
          available ? 'Namecheap-backed offer without a registry timestamp' : 'Not offered by Vee3'));
    }
    const params = new URLSearchParams({ domain: domains[0], years: '1' });
    const q = z.object({
      domain: name, years: z.literal(1), available: z.boolean(), is_premium: z.boolean(),
      token_cost: tokens.nullish(), domain_credits_applied: tokens.nullish(),
    }).parse(await json(veeApi + 'registration-quote?' + params, init));
    return [result(q.domain, q.available ? 'unknown' : 'unavailable', 'registrar',
      'Namecheap-backed Vee3 quote, independent availability confirmation required',
      q.available && q.token_cost != null ? {
        currency: 'UNKNOWN', unit: 'Vee3 tokens', registrationCost: q.token_cost, minimumRegistrationYears: 1,
        mandatoryFees: 200, feesIncluded: true, premium: q.is_premium,
        promotion: q.domain_credits_applied ? q.domain_credits_applied + ' domain credits applied' : undefined,
      } : undefined)];
  },
});

const dotRow = z.object({
  domain: name, status: z.enum(['available', 'taken', 'uncertain']),
  method: z.enum(['rdap', 'whois', 'dns', 'upstream', 'cache']),
  cached: z.boolean().optional(), checkedAt: date.optional(),
  cheapestFirstYear: z.object({
    registrarName: z.string().regex(/^[a-z0-9. -]{1,64}$/i),
    firstYearUsd: z.unknown().transform(money), renewalUsd: z.unknown().transform(money),
  }).nullish(),
});

async function dots(names: string[], tlds: string[]) {
  // Keep every call in the core pricing tier. Sending no handles disables
  // third-party username checks, including the default developer platforms.
  const data = await json('https://dotslug.com/api/v1/check', post({
    names, tlds, handles: [],
  }, process.env.DOTSLUG_API_KEY?.trim()));
  const batch = z.object({ results: z.array(z.object({ domains: z.array(z.unknown()) })) }).parse(data);
  return batch.results.flatMap(r => r.domains).flatMap(item => {
    const parsed = dotRow.safeParse(item);
    if (!parsed.success) return [];
    try {
      const { sld, tld } = splitDomain(parsed.data.domain);
      return names.includes(sld) && tlds.includes(tld) ? [parsed.data] : [];
    } catch { return []; }
  });
}

const singleLabel = (tld: string) => /^[a-z]{2,63}$/.test(tld);
export const dotslug = defineProvider({
  id: 'dotslug', name: 'Dotslug', upstream: 'dotslug', credentials: [], optional: ['DOTSLUG_API_KEY'],
  metered: true, batchSize: 3, maxRequests: 3, estimates: true, requestsPerDomain: 1,
  rateLimits: [{ units: 'requests', limit: 5, windowMs: 86_400_000 }],
  notes: ['Anonymous trial or prepaid units. Three names per request. No handle checks.'],
  async check(domains) {
    const groups = new Map<string, string[]>();
    const checked: CheckResult[] = [];
    for (const domain of domains) {
      const { sld, tld } = splitDomain(domain);
      if (!singleLabel(tld) || sld.startsWith('xn--')) {
        checked.push(result(domain, 'unsupported', 'indexed', 'Unsupported Dotslug extension or slug'));
        continue;
      }
      const names = groups.get(tld) ?? [];
      names.push(sld);
      groups.set(tld, names);
    }
    for (const [tld, names] of groups) {
      let rows: z.infer<typeof dotRow>[];
      try { rows = await dots(names, [tld]); } catch (error) {
        // Stop on failure to avoid spending additional prepaid units.
        if (!checked.length) throw error;
        reportPartial('Dotslug stopped after one extension failed');
        break;
      }
      for (const row of rows) {
        const method = row.cached || row.method === 'cache' || row.method === 'upstream' ? 'indexed' : row.method;
        const price = row.cheapestFirstYear;
        checked.push({ ...result(row.domain, row.status === 'taken' ? 'unavailable' : 'unknown', method,
          'Dotslug non-binding search signal', !price || price.firstYearUsd === undefined ? undefined : {
            currency: 'USD', registrationCost: price.firstYearUsd, renewalCost: price.renewalUsd,
            seller: price.registrarName, exact: false, note: 'Lowest catalog first-year price at Dotslug',
          }), checkedAt: row.checkedAt });
      }
    }
    return checked;
  },
  async suggest(query, tlds) {
    const label = tokenizeQuery(query).join('').slice(0, 63);
    const extensions = tlds.filter(singleLabel).slice(0, 10);
    if (tlds.length !== extensions.length) reportPartial('Dotslug covers ten single-label ASCII extensions');
    if (!label || !extensions.length) return [];
    return (await dots([label], extensions)).filter(r => r.status === 'available').map(r => r.domain);
  },
});
