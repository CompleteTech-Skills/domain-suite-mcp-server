/**
 * First-party services found via the MCP Registry and CLI sources. Their REST
 * interfaces expose reads directly, without launching purchase-enabled CLIs.
 * Operation references and evidence limits are in docs/providers/oss-retail.json.
 */
import { z } from 'zod';
import { normalizeDomain, splitDomain } from '../domain-utils.js';
import { json, ProviderError, reportPartial } from '../http.js';
import { defineProvider, money, result, type CheckResult, type SearchProvider } from './base.js';

const domainName = z.string().min(1).max(255);
const jsonHeaders = { 'Content-Type': 'application/json' };
const bearer = (value: string) => ({ Authorization: 'Bearer ' + value });
const cents = (amount: unknown, scale = 100) =>
  typeof amount === 'number' && Number.isSafeInteger(amount) && amount >= 0 ? amount / scale : undefined;

/** Both endpoints accept a single label and multiple suffixes per request. */
async function byLabel(domains: string[], lookup: (label: string, tlds: string[]) => Promise<CheckResult[]>) {
  const labels = new Map<string, string[]>();
  for (const domain of domains) {
    const { sld, tld } = splitDomain(domain);
    labels.set(sld, [...(labels.get(sld) ?? []), tld]);
  }
  const checks: CheckResult[] = [];
  for (const [label, tlds] of labels) {
    try {
      for (const row of await lookup(label, tlds)) {
        try {
          const { sld, tld } = splitDomain(row.domain);
          if (sld === label && tlds.includes(tld)) checks.push(row);
        } catch { /* The batch matcher reports every invalid or missing name. */ }
      }
    } catch (error) {
      // The CLI persists throttles and retry windows from the thrown error.
      if (!checks.length || (error instanceof ProviderError && (error.retryable || error.retryAfter !== undefined))) {
        throw error;
      }
      // Preserve completed labels on a malformed response. The batch matcher
      // marks every remaining domain as a failed check.
      break;
    }
  }
  return checks;
}

const bloomRow = z.object({ domain: domainName, tld: z.string(), available: z.boolean() });
const bloomfilter = defineProvider({
  id: 'bloomfilter', name: 'Bloomfilter', upstream: 'bloomfilter', credentials: [],
  // Each domain may require a separate request, including in a CLI batch.
  batchSize: 10, concurrency: 1, requestsPerDomain: 1,
  rateLimits: [{ units: 'domains', limit: 60, windowMs: 60_000 }],
  notes: ['Native batches cover a single label across multiple TLDs. Pricing is denominated in USDC.'],
  async check(domains) {
    return byLabel(domains, async (label, tlds) => {
      const params = new URLSearchParams({ query: label, tlds: tlds.join(',') });
      const data = await json('https://api.bloomfilter.xyz/domains/search?' + params);
      if (data?.query !== label || !Array.isArray(data.results)) throw new Error('Invalid Bloomfilter results');
      const checks: CheckResult[] = [];
      for (const raw of data.results) {
        const row = bloomRow.safeParse(raw);
        if (!row.success) continue;
        const { domain, available, tld } = row.data;
        if (domain.toLowerCase().replace(/\.$/, '') === label + '.' + tld.toLowerCase()) {
          checks.push(result(domain, available ? 'available' : 'unavailable', 'registrar',
            'Bloomfilter search result. Registry freshness unspecified.'));
        }
      }
      return checks;
    });
  },
  async estimate(tld) {
    const price = await json('https://api.bloomfilter.xyz/domains/pricing/' + encodeURIComponent(tld));
    const registrationCost = money(price?.registration_price_usd);
    if (price?.tld !== tld || price.currency !== 'USDC' || registrationCost === undefined) {
      throw new Error('Invalid Bloomfilter TLD price');
    }
    return { currency: price.currency, registrationCost, renewalCost: money(price.renewal_price_usd),
      transferCost: money(price.transfer_price_usd), note: 'Catalog estimate payable in USDC.' };
  },
});

const kleapRow = z.object({
  domain: domainName, status: z.enum(['free', 'active']), purchasable: z.boolean().optional(),
  price: z.unknown(), currency: z.string().nullish(),
});
const kleap = defineProvider({
  id: 'kleap', name: 'Kleap', upstream: 'kleap', credentials: ['KLEAP_API_KEY'],
  batchSize: 5, quotes: true, concurrency: 1, requestsPerDomain: 1,
  async check(domains) {
    return byLabel(domains, async (label, tlds) => {
      const data = await json('https://kleap.co/api/v1/domains/search', {
        method: 'POST', headers: { ...jsonHeaders, ...bearer(process.env.KLEAP_API_KEY!) },
        body: JSON.stringify({ query: label, tlds: tlds.map(tld => '.' + tld) }),
      });
      if (!Array.isArray(data?.results)) throw new Error('Invalid Kleap response');
      const checks: CheckResult[] = [];
      for (const raw of data.results) {
        const item = kleapRow.safeParse(raw);
        if (!item.success) continue;
        const { domain, status, purchasable, price, currency } = item.data;
        if (status === 'active') checks.push(result(domain, 'unavailable', 'registrar', 'Active domain at Kleap.'));
        else if (purchasable === false) {
          checks.push(result(domain, 'unsupported', 'registrar', 'Kleap does not offer this name.'));
        } else {
          const amount = money(price);
          checks.push(result(domain, 'available', 'registrar', 'Kleap reports a free name.',
            amount === undefined ? undefined : { currency: currency ?? 'UNKNOWN', reportedAmount: amount,
              note: 'Domain search price. Term unspecified.' }));
        }
      }
      return checks;
    });
  },
});

const nameMyRow = z.object({
  domain: domainName, available: z.boolean(), isPremium: z.boolean().nullish(),
  priceUsd: z.number().nonnegative().nullish(), renewalPrice: z.string().nullish(), currency: z.string().nullish(),
});
// OpenAPI v1 publishes the base name and TLD options separately. The provider's
// MCP reference also documents option records containing complete domain names.
const nameSuggestion = z.union([
  z.object({ name: domainName, domains: z.array(z.object({ tld: domainName, available: z.boolean() })) }),
  z.object({ tldOptions: z.array(z.object({ domain: domainName, available: z.boolean() })) }),
]);
// Only apply the first-year convention to TLDs documented in NameMyApp's pricing guide.
const nameMyTerms = new Map([['com', 1], ['io', 1], ['ai', 2], ['co', 1], ['tech', 1], ['net', 1]]);
const nameMyApp = defineProvider({
  id: 'namemyapp', name: 'NameMyApp', upstream: 'dynadot', credentials: [],
  optional: ['NAMEMYAPP_API_KEY'], suggestCredentials: ['NAMEMYAPP_API_KEY'], suggestMetered: true,
  batchSize: 50, quotes: true, rateLimits: [{ units: 'requests', limit: 200, windowMs: 3_600_000 }],
  notes: ['Public bulk search. AI generation needs NAMEMYAPP_API_KEY and metered opt-in. Premium results may include resale.'],
  async check(names) {
    const data = await json('https://namemy.app/api/public/domains/check', {
      method: 'POST', headers: jsonHeaders, body: JSON.stringify({ names, withProposal: false }),
    });
    if (!Array.isArray(data?.results)) throw new Error('Invalid NameMyApp results');
    const rows: CheckResult[] = [];
    for (const raw of data.results) {
      const item = nameMyRow.safeParse(raw);
      if (!item.success) continue;
      const { domain, available, priceUsd, renewalPrice, isPremium, currency } = item.data;
      let years: number | undefined;
      try { years = nameMyTerms.get(splitDomain(domain).tld); } catch { continue; }
      if (!available) rows.push(result(domain, 'unavailable', 'registrar', 'Unavailable at NameMyApp.'));
      else if (isPremium) rows.push(result(domain, 'unknown', 'registrar',
        'NameMyApp premium offer may be aftermarket. Registration unconfirmed.'));
      else rows.push(result(domain, 'available', 'registrar', 'Retail check without registry provenance.',
        priceUsd == null ? undefined : { currency: 'USD', reportedAmount: priceUsd,
          minimumRegistrationYears: years, registrationCost: years ? priceUsd : undefined,
          renewalCost: currency?.toUpperCase() === 'USD' && renewalPrice?.startsWith('$')
            ? money(renewalPrice.slice(1)) : undefined,
          premium: isPremium ?? undefined, note: years ? 'Annual price.' : 'Initial price. Term unspecified.' }));
    }
    return rows;
  },
  async suggest(query, tlds, limit) {
    const data = await json('https://namemy.app/api/v1/names/generate', {
      method: 'POST', headers: { ...jsonHeaders, ...bearer(process.env.NAMEMYAPP_API_KEY!) },
      body: JSON.stringify({ description: query, tlds: tlds.map(tld => '.' + tld), count: limit }),
    });
    return z.array(nameSuggestion).parse(data?.results).flatMap(item => {
      if ('tldOptions' in item) return item.tldOptions.filter(option => option.available).map(option => option.domain);
      return item.domains.filter(option => option.available).map(option => item.name + '.' + option.tld.replace(/^\./, ''));
    });
  },
});

const offer = z.object({
  name: domainName, available: z.boolean(), min_years: z.number().int().positive().nullish(),
  price_usd: z.unknown(), renewal_usd: z.unknown(), premium: z.boolean().optional(),
  claims_notice: z.string().nullish(),
});

async function noClickSearch(query: string, tlds: string[], limit: number) {
  const params = new URLSearchParams({ q: query, limit: String(Math.min(limit, 50)) });
  if (tlds.length) params.set('tlds', tlds.join(','));
  const response = await json('https://api.noclick.com/v1/domains/search?' + params, {
    headers: bearer(process.env.NOCLICK_API_KEY!),
  });
  return z.array(offer).parse(Array.isArray(response) ? response : response?.data);
}

const noClick = defineProvider({
  id: 'noclick', name: 'NoClick', upstream: 'noclick', credentials: ['NOCLICK_API_KEY'],
  batchSize: 1, quotes: true,
  async check([domain]) {
    return (await noClickSearch(domain, [], 1)).map(row => {
      if (!row.available) return result(row.name, 'unavailable', 'registrar', 'Unavailable at NoClick.');
      const years = row.min_years ?? undefined;
      const total = money(row.price_usd);
      const renewal = money(row.renewal_usd);
      return result(row.name, row.premium ? 'premium' : 'available', 'registrar',
        row.claims_notice ? 'Trademark claims notice applies. Review at NoClick.' : 'NoClick registrar search.',
        { currency: 'USD', premium: row.premium, minimumRegistrationYears: years, totalInitialCost: total,
          registrationCost: years === 1 ? total : undefined, renewalTermCost: renewal,
          renewalCost: years === 1 ? renewal : undefined });
    });
  },
  async suggest(query, tlds, limit) {
    return (await noClickSearch(query, tlds, limit)).filter(row => row.available).map(row => row.name);
  },
});

// ThatMgmt and BorgLayer describe result rows but do not pin a list container.
// Accept only a direct array or an unambiguous single array at the top level.
// Never search nested objects, parse prose or follow URLs for names.
function records(payload: unknown): unknown[] {
  if (Array.isArray(payload)) return payload;
  if (payload && typeof payload === 'object' && !('error' in payload)) {
    const arrays = Object.values(payload).filter(Array.isArray);
    if (arrays.length === 1) return arrays[0];
  }
  throw new Error('Expected a single results array');
}

function suggestedNames(payload: unknown) {
  return z.array(z.union([domainName, z.object({ domain: domainName })])).parse(records(payload))
    .map(row => typeof row === 'string' ? row : row.domain);
}

const thatMgmt = defineProvider({
  id: 'thatmgmt', name: 'ThatMgmt', upstream: 'thatmgmt', credentials: [], batchSize: 1,
  quotes: true, optional: ['TMGMT_API_KEY'], suggestCredentials: ['TMGMT_API_KEY'],
  notes: ['Public supplier quote. Suggestions need a ThatMgmt tenant key.'],
  async check([domain]) {
    const params = new URLSearchParams({ domain, period: '1' });
    const row = await json('https://api.thatmgmt.com/v1/public/quote?' + params);
    if (row?.action !== 'public.quote' || normalizeDomain(row.domain) !== domain ||
        typeof row.available !== 'boolean') throw new Error('Invalid ThatMgmt quote');
    if (!row.available) return [result(domain, 'unavailable', 'registrar', 'ThatMgmt declined to quote this name.')];
    const total = cents(row.totalCents);
    if (row.currency !== 'USD' || row.periodYears !== 1 || total === undefined) {
      reportPartial('Unsupported ThatMgmt quote currency, amount or term.');
      return [result(domain, 'available', 'registrar', 'ThatMgmt availability only.')];
    }
    return [result(domain, 'available', 'registrar', 'ThatMgmt supplier quote. Registry freshness unspecified.',
      { currency: 'USD', minimumRegistrationYears: 1, registrationCost: total, totalInitialCost: total,
        feesIncluded: true, mandatoryFees: cents(row.platformCutCents) })];
  },
  async suggest(query, tlds, limit) {
    const params = new URLSearchParams({ query, tlds: tlds.join(','), pageSize: String(limit) });
    return suggestedNames(await json('https://api.thatmgmt.com/v1/domains/suggestions?' + params,
      { headers: bearer(process.env.TMGMT_API_KEY!) }));
  },
});

const borgLayer = defineProvider({
  id: 'borglayer', name: 'BorgLayer', upstream: 'borglayer', credentials: ['BORGLAYER_API_KEY'], batchSize: 1,
  notes: ['Search needs domains.read. Market search filters the first 100 entries locally and needs marketplace.read.'],
  async suggest(query) {
    if (query.length > 64) throw new Error('BorgLayer query too long');
    return suggestedNames(await json('https://api.borglayer.com/api/v1/search?' + new URLSearchParams({ q: query }),
      { headers: bearer(process.env.BORGLAYER_API_KEY!) }));
  },
  async resale(query, tlds, limit) {
    const data = await json('https://api.borglayer.com/api/v1/marketplace/listings?limit=100&offset=0',
      { headers: bearer(process.env.BORGLAYER_API_KEY!) });
    const listing = z.object({ domain_name: domainName, currency: z.literal('USDC'),
      price_micro: z.number().int().positive().safe() });
    const rows = records(data);
    return rows.slice(0, 100).flatMap(raw => {
      const entry = listing.safeParse(raw);
      if (!entry.success) {
        reportPartial('Invalid BorgLayer listing.');
        return [];
      }
      const { domain_name: domain, price_micro, currency } = entry.data;
      try {
        if (!domain.toLowerCase().includes(query.toLowerCase()) ||
            (tlds.length && !tlds.includes(splitDomain(domain).tld))) return [];
      } catch { return []; }
      return [{ domain, currency, price: cents(price_micro, 1_000_000), kind: 'marketplace' }];
    }).slice(0, limit);
  },
});

const seoBacklinks = defineProvider({
  id: 'seo-backlinks', name: 'SEO Backlinks', upstream: 'seo-backlinks',
  credentials: ['SEO_BACKLINKS_API_KEY'], batchSize: 1, metered: true, maxRequests: 2,
  notes: ['Local keyword filter over the latest 100 backlink drop previews. No registration guarantee.'],
  async suggest(query, tlds, limit) {
    const headers = { 'X-API-Key': process.env.SEO_BACKLINKS_API_KEY! };
    const latest = await json('https://api.seo-backlinks.net/drops/recent?limit=1', { headers });
    if (!Array.isArray(latest?.days)) throw new Error('Invalid SEO Backlinks drop dates');
    if (!latest.days.length) return [];
    const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).parse(latest.days[0]?.date);
    const rows = await json('https://api.seo-backlinks.net/drops/' + date + '/available-bl-preview', { headers });
    if (rows?.date !== date) throw new Error('Mismatched SEO Backlinks drop date');
    const keywords = query.toLowerCase().split(/\s+/);
    return z.array(z.object({ domain: domainName })).parse(rows.preview).slice(0, 100).flatMap(({ domain }) => {
      try {
        const { sld, tld } = splitDomain(domain);
        return keywords.some(word => sld.includes(word)) && tlds.includes(tld) ? [domain] : [];
      } catch { return []; }
    }).slice(0, limit);
  },
});

const instaRow = z.object({ domain: domainName, available: z.boolean(), price_cents: z.unknown() });

// The bundled domain_lookup.py maps RDAP transport failures and real registrations
// to the same negative. A positive means no object, not a registry check.
function instaObservation(row: z.infer<typeof instaRow>) {
  const price = row.available ? cents(row.price_cents) : undefined;
  return result(row.domain, 'unknown', 'rdap',
    row.available ? 'No matching RDAP object.' : 'Registration or inconclusive RDAP response.',
    price === undefined ? undefined : { currency: 'USD', registrationCost: price,
      note: 'Annual reseller price. Minimum term unknown.' });
}

const instaDomain = defineProvider({
  id: 'instadomain', name: 'InstaDomain', upstream: 'opensrs', credentials: [], batchSize: 50, quotes: true,
  notes: ['Single checks include retail prices. Batch checks are RDAP hints only. Host reachability unverified.'],
  async check(domains) {
    if (domains.length === 1) {
      const row = await json('https://instadomain.fly.dev/check/' + encodeURIComponent(domains[0]));
      return [instaObservation(instaRow.parse(row))];
    }
    const data = await json('https://instadomain.fly.dev/check', {
      method: 'POST', headers: jsonHeaders, body: JSON.stringify({ domains }),
    });
    if (!Array.isArray(data?.available) || !Array.isArray(data?.taken)) throw new Error('Invalid InstaDomain results');
    const checks: CheckResult[] = [];
    for (const [group, expected] of [[data.available, true], [data.taken, false]] as const) {
      for (const raw of group) {
        const row = instaRow.safeParse(raw);
        if (row.success && row.data.available === expected) {
          checks.push(instaObservation({ domain: row.data.domain, available: expected }));
        }
      }
    }
    return checks;
  },
  async suggest(query) {
    const params = new URLSearchParams({ keyword: query });
    const data = await json('https://instadomain.fly.dev/suggest?' + params);
    return z.array(instaRow).parse(data?.available).filter(row => row.available).map(row => row.domain);
  },
});

export const providers: SearchProvider[] = [
  bloomfilter, nameMyApp, noClick, thatMgmt, borgLayer, seoBacklinks, instaDomain, kleap,
];
