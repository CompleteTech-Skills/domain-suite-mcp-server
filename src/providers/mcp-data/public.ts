import { z } from 'zod';
import { defineProvider, money, result } from '../base.js';
import { json } from '../../http.js';
import { normalizeDomain, splitDomain } from '../../domain-utils.js';
import { candidates } from '../mcp/names.js';

const years = z.number().int().min(1).max(10);
const optionalMoney = z.unknown().transform(money);
const name = z.string().min(1).max(254);
const seller = z.string().regex(/^[a-z0-9 ._&-]{1,80}$/i).optional().catch(undefined);
const orbitBase = 'https://www.orbitfour.com/api/v1';
const orbitReply = z.object({
  name, error: z.string().optional(), available: z.boolean().nullish(), reason: z.string().nullish(),
  premium: z.boolean().optional(), currency: z.string().optional(), min_years: years.optional(),
  pricing_source: z.string().optional(), icann_fee: optionalMoney, registration: optionalMoney,
  renewal_total: optionalMoney, transfer: optionalMoney,
  first_term: z.object({ years, total: optionalMoney }).nullish(),
  pricing_sources: z.object({ renewal: z.string(), transfer: z.string() }).optional(),
});

function withFee(amount?: number, fee?: number) {
  return amount === undefined || fee === undefined ? undefined : Math.round((amount + fee) * 100) / 100;
}

export const orbitfour = defineProvider({
  id: 'orbitfour', name: 'OrbitFour', upstream: 'orbitfour', credentials: [], batchSize: 10, quotes: true,
  async check(domains) {
    const reply = await json(orbitBase + '/domains/check?names=' + domains.join(','));
    return z.array(z.unknown()).parse(reply?.domains).flatMap(item => {
      const parsed = orbitReply.safeParse(item);
      if (!parsed.success) return [];
      const row = parsed.data;
      if (row.error) return [result(row.name, 'unsupported', 'registry', 'Invalid or unsupported by OrbitFour')];
      if (row.available !== true) {
        return [result(row.name, row.available !== false ? 'unknown' : row.reason === 'taken' ? 'registered'
          : row.reason === 'reserved' ? 'reserved' : row.reason === 'unavailable' ? 'unavailable' : 'unknown',
        'registry', 'OrbitFour registry response')];
      }
      const confirmed = (row.pricing_source === 'registry' || row.pricing_source === 'baseline')
        && row.currency === 'USD' && row.first_term?.years === row.min_years && row.first_term?.total !== undefined;
      return [result(row.name, row.premium ? 'premium' : 'available', 'registry',
        confirmed ? 'Live registry check. First term includes ICANN fees.' : 'Live registry check without a final price',
        confirmed ? {
          currency: 'USD', registrationCost: withFee(row.registration, row.icann_fee),
          mandatoryFees: row.icann_fee, feesIncluded: true, premium: row.premium,
          minimumRegistrationYears: row.min_years, totalInitialCost: row.first_term!.total,
          renewalCost: row.pricing_sources?.renewal !== 'unconfirmed' ? row.renewal_total : undefined,
          transferCost: row.pricing_sources?.transfer !== 'unconfirmed' ? withFee(row.transfer, row.icann_fee) : undefined,
        } : undefined)];
    });
  },
  async suggest(query, tlds, limit) {
    const params = new URLSearchParams({ q: query, tlds: tlds.join(','), limit: String(Math.min(25, limit)) });
    const reply = await json(orbitBase + '/domains/search?' + params);
    return z.array(z.object({ name })).parse(reply?.suggestions).map(s => s.name);
  },
  async estimate(tld) {
    const reply = await json(orbitBase + '/pricing/' + tld);
    const row = z.object({ tld: z.literal(tld), min_years: years, registration_total: optionalMoney,
      icann_fee: optionalMoney, renewal_total: optionalMoney, transfer_total: optionalMoney }).parse(reply?.data);
    return row.registration_total === undefined ? null : {
      currency: 'USD', minimumRegistrationYears: row.min_years, registrationCost: row.registration_total,
      mandatoryFees: row.icann_fee, feesIncluded: true, renewalCost: row.renewal_total, transferCost: row.transfer_total,
    };
  },
});

const tldersBase = 'https://www.tlders.com/api/v1';
const tldersHeaders = () => ({ Authorization: 'Bearer ' + process.env.TLDERS_API_KEY });
const nonzero = z.unknown().transform(value => money(value) || undefined); // TLDers: zero means unknown.
export const tlders = defineProvider({
  id: 'tlders', name: 'TLDers', upstream: 'rdap', credentials: ['TLDERS_API_KEY'], batchSize: 100,
  async check(domains) {
    const reply = await json(tldersBase + '/domains/availability', {
      method: 'POST', headers: { ...tldersHeaders(), 'Content-Type': 'application/json' }, body: JSON.stringify({ domains }),
    });
    return z.array(z.object({ domain: name.nullable(), available: z.boolean().nullable(), error: z.string().optional() }))
      .parse(reply?.data).flatMap(r => !r.domain ? [] : [result(r.domain,
        r.error ? 'failed' : r.available === false ? 'registered' : 'unknown', 'rdap', 'TLDers RDAP with WHOIS fallback')]);
  },
  async estimate(tld) {
    const reply = await json(tldersBase + '/tlds/' + tld, { headers: tldersHeaders() });
    const rows = z.object({ tld: z.literal(tld), currentPrices: z.array(z.object({
      currency: z.string(), priceRegister: nonzero, priceRenew: nonzero, priceTransfer: nonzero,
      promoCode: z.string().nullish(), registrar: z.object({ name: seller }).nullish(),
    })) }).parse(reply?.data).currentPrices;
    return rows.filter(p => p.priceRegister !== undefined).slice(0, 200).map(price => ({
      seller: price.registrar?.name,
      currency: price.currency, registrationCost: price.priceRegister, renewalCost: price.priceRenew,
      transferCost: price.priceTransfer, promotion: price.promoCode ? 'Coupon required' : undefined,
      note: 'Daily TLDers catalog price.',
    }));
  },
});

const bestSchema = z.object({
  domain: name, status: z.enum(['available', 'premium', 'likely_available', 'taken', 'reserved', 'unknown']),
  available: z.boolean().nullable(), confirmedBy: z.enum(['registry', 'registrar', 'dns']).nullish(),
  price: z.object({ registrar: seller, firstYear: optionalMoney, renewal: optionalMoney, coupon: z.string().optional() }).nullish(),
  forSale: z.object({ type: z.enum(['buy_now', 'auction', 'make_offer']), price: optionalMoney }).optional(),
});
async function domainCheckBest(domains: string[]) {
  const reply = await json('https://domaincheck.best/api/check?d=' + domains.join(','));
  return z.array(bestSchema).parse(reply?.results);
}

export const best = defineProvider({
  id: 'domaincheck-best', name: 'domaincheck.best', upstream: 'domaincheck-best',
  credentials: [], batchSize: 20, bulk: false, estimates: true,
  rateLimits: [{ units: 'requests', limit: 20, windowMs: 60_000 }],
  notes: ['For individual searches only. Resale lookup checks a name on the requested extensions.'],
  async check(domains) {
    return (await domainCheckBest(domains)).map(r => {
      const evidence = r.confirmedBy === 'dns' ? 'dns' : r.confirmedBy === 'registrar' ? 'registrar' : 'indexed';
      const status = r.status === 'reserved' ? 'reserved'
        : r.status === 'taken' && r.available === false && evidence !== 'dns' ? 'unavailable' : 'unknown';
      return result(r.domain, status, evidence, 'Comparison site. Source data may be delayed.',
        r.price?.firstYear === undefined ? undefined : {
          seller: r.price.registrar, currency: 'USD', registrationCost: r.price.firstYear, renewalCost: r.price.renewal, exact: false,
          premium: r.status === 'premium', promotion: r.price.coupon ? 'Coupon required' : undefined, note: 'Before taxes.',
        });
    });
  },
  async resale(query, tlds, limit) {
    const names = candidates(query, tlds, Math.min(limit, 20));
    if (!names.length) return [];
    const rows = await domainCheckBest(names);
    return rows.flatMap(r => r.forSale && names.includes(normalizeDomain(r.domain)) && r.status === 'taken'
      ? [{ domain: r.domain, kind: r.forSale.type, price: r.forSale.price, currency: 'USD' }] : []);
  },
});

export const argcli = defineProvider({
  id: 'argcli', name: 'argcli.ar', upstream: 'NIC Argentina', credentials: [], batchSize: 1, estimates: true,
  notes: ['Managed registration initially under the operator’s CUIT. Transfer requires TAD.'],
  async check([domain]) {
    if (!['ar', 'com.ar', 'net.ar'].includes(splitDomain(domain).tld)) {
      return [result(domain, 'unsupported', 'whois', 'Only .ar, .com.ar and .net.ar')];
    }
    const r = z.object({ domain: name, available: z.boolean(), priceArs: optionalMoney })
      .parse(await json('https://argcli.ar/v1/domains/check?domain=' + domain));
    return [result(r.domain, r.available ? 'unknown' : 'unavailable', 'whois', 'NIC Argentina RDAP/WHOIS observation',
      r.priceArs === undefined ? undefined : {
        currency: 'ARS', registrationCost: r.priceArs, exact: false, feesIncluded: true,
        note: 'Annual managed registration under operator CUIT.',
      })];
  },
});

export const sentinel = defineProvider({
  id: 'domain-sentinel', name: 'Domain Sentinel', upstream: 'rdap', credentials: [], batchSize: 1,
  rateLimits: [{ units: 'requests', limit: 5, windowMs: 60_000 }, { units: 'requests', limit: 50, windowMs: 86_400_000 }],
  async check([domain]) {
    const r = z.object({
      domain: name, available: z.boolean().nullable(), checkMethod: z.enum(['rdap', 'whois43', 'dns']),
      registryBusy: z.object({}).optional(), lookedUpAt: z.string().optional(),
    }).parse(await json('https://api.domain-sentinel.com/v1/lookup/' + domain));
    const age = Date.now() - Date.parse(r.lookedUpAt ?? '');
    const fresh = age >= 0 && age <= 300_000 && !r.registryBusy;
    const evidence = r.checkMethod === 'whois43' ? 'whois' : r.checkMethod;
    return [{ ...result(r.domain, fresh && evidence !== 'dns' && r.available === false ? 'registered' : 'unknown',
      evidence, fresh ? 'Registration observation only' : 'Busy registry or missing fresh observation'),
      checkedAt: fresh ? new Date(r.lookedUpAt!).toISOString() : undefined }];
  },
});

const threeBase = 'https://three.ws/api/domains/';
const annual = z.object({ currency: z.string(), termYears: z.literal(1), registrationUsd: optionalMoney, renewalUsd: optionalMoney });
export const three = defineProvider({
  id: 'three-ws', name: 'three.ws', upstream: 'google-cloud', credentials: [], batchSize: 1, quotes: true,
  rateLimits: [{ units: 'requests', limit: 40, windowMs: 3_600_000 }],
  async check([domain]) {
    const r = annual.extend({ domain: name, cached: z.boolean(), available: z.boolean(), reason: z.string().nullable() })
      .parse(await json(threeBase + 'check?domain=' + domain));
    const status = r.reason === 'unsupported_tld' ? 'unsupported' : r.cached ? 'unknown' :
      r.available && r.reason === null ? 'available' : !r.available && r.reason === 'registered' ? 'registered' : 'unknown';
    return [result(r.domain, status, r.cached ? 'indexed' : 'registry',
      r.cached ? 'Cached for up to five minutes' : 'Google Cloud Domains registration parameters',
      r.available && r.registrationUsd !== undefined && r.currency === 'USD' ? {
        currency: 'USD', registrationCost: r.registrationUsd, renewalCost: r.renewalUsd,
        minimumRegistrationYears: r.termYears, exact: !r.cached,
      } : undefined)];
  },
  async estimate(tld) {
    const data = await json(threeBase + 'pricing?tld=' + tld);
    const row = z.array(annual.extend({ tld: z.literal(tld) })).parse(data?.tlds)[0];
    return row?.currency === 'USD' && row.registrationUsd !== undefined ? {
      currency: 'USD', registrationCost: row.registrationUsd, renewalCost: row.renewalUsd, minimumRegistrationYears: 1,
      note: 'Google Cloud Domains price snapshot.',
    } : null;
  },
  async suggest(query, tlds, limit) {
    const params = new URLSearchParams({ q: query, tlds: tlds.slice(0, 6).join(','), limit: String(Math.min(limit, 20)) });
    const data = await json(threeBase + 'search?' + params);
    return z.array(z.object({ domain: name, available: z.boolean() })).parse(data?.results)
      .filter(r => r.available).map(r => r.domain);
  },
});

export const intel = defineProvider({
  id: 'domain-intel-ideas', name: 'K56-y Domain Intel', upstream: 'domain-intel-ideas', credentials: [], batchSize: 1,
  async suggest(query, _tlds, limit) {
    const company = z.string().min(2).max(120).parse(query);
    const data = await json('https://mcp-domain-intel.qdtns53.workers.dev/api/company/ideas?' + new URLSearchParams({ company }));
    return z.object({ domains: z.array(name).max(12), status: z.literal('not_checked') }).parse(data).domains.slice(0, limit);
  },
});

export const rdapapi = defineProvider({
  id: 'rdapapi', name: 'RDAP API', upstream: 'rdap', credentials: ['RDAPAPI_KEY'], batchSize: 10,
  metered: true, maxRequests: 1, notes: ['Pro or Business. Each name is billable, including misses.'],
  async check(domains) {
    const response = await json('https://rdapapi.io/api/v1/domains/bulk', {
      method: 'POST', headers: { Authorization: 'Bearer ' + process.env.RDAPAPI_KEY!, 'Content-Type': 'application/json' },
      body: JSON.stringify({ domains, follow: false, whois: true }),
    });
    return z.array(z.object({
      domain: name, status: z.enum(['success', 'error']), error: z.string().nullish(),
      data: z.object({ domain: name }).nullish(),
      meta: z.object({ source: z.enum(['rdap', 'whois']), cached: z.boolean().optional() }).nullish(),
    })).parse(response?.results).map(row => {
      const evidence = row.meta?.cached === false ? row.meta.source : 'indexed';
      if (row.status === 'success' && row.data && row.meta && !row.error &&
          normalizeDomain(row.data.domain) === normalizeDomain(row.domain)) {
        return result(row.domain, 'registered', evidence, 'RDAP API returned a registration record');
      }
      const code = row.status === 'error' ? row.error : null;
      const status = code === 'domain_reserved' ? 'reserved' : code === 'not_registrable' || code === 'not_supported' ?
        'unsupported' : code === 'not_found' ? 'unknown' : 'failed';
      return result(row.domain, status, evidence, status === 'failed' ? 'Unusable registration lookup' :
        status === 'reserved' ? 'Reservation reported by RDAP API' : 'No registration record established');
    });
  },
});

export const how = defineProvider({
  id: 'how-is', name: 'how.is', upstream: 'dns.pizza', credentials: [], batchSize: 1, estimates: true,
  rateLimits: [{ units: 'requests', limit: 20, windowMs: 86_400_000 }],
  notes: ['Free allowance only. Other clients on this IP share the daily limit.'],
  async check([domain]) {
    const response = await json('https://how.is/v1/domain/available', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ domain }),
    });
    const row = z.object({
      available: z.boolean().nullable(), source: z.enum(['rdap', 'dns']),
      price: z.object({ registration_usd: optionalMoney, renewal_usd: optionalMoney, registrar: seller }).nullish(),
    }).parse(response?.data);
    return [result(domain, row.available === false && row.source === 'rdap' ? 'registered' : 'unknown',
      row.source, 'Registration data observation only', row.price?.registration_usd === undefined ? undefined : {
        currency: 'USD', registrationCost: row.price.registration_usd, renewalCost: row.price.renewal_usd,
        seller: row.price.registrar, exact: false, note: 'Standard published price.',
      })];
  },
});

async function trip(tool: 'bulk-domain-checker' | 'domain-name-ideas' | 'expiring-domain-finder', args: object) {
  const response = await json('https://api.domaintrips.com/v1/tools/' + tool, {
    method: 'POST', headers: { 'x-api-key': process.env.DOMAINTRIPS_KEY!, 'Content-Type': 'application/json' },
    body: JSON.stringify(args),
  });
  return z.object({ success: z.literal(true), cached: z.boolean(),
    data: z.object({ results: z.array(z.unknown()) }) }).parse(response);
}

function tripKeywords(query: string, tlds: string[]) {
  const keywords = z.array(z.string().regex(/^[a-z0-9]{2,24}$/i)).min(1).max(5).parse(query.trim().split(/\s+/));
  return { keywords, tlds: tlds.slice(0, 6) };
}

export const trips = defineProvider({
  id: 'domaintrips', name: 'DomainTrips', upstream: 'domaintrips', credentials: ['DOMAINTRIPS_KEY'],
  batchSize: 50, metered: true, maxRequests: 2,
  notes: ['Billed even on cache hits. Batch check 6 credits, keyword ideas 96, expiry research 19.'],
  async check(domains) {
    const response = await trip('bulk-domain-checker', { domains });
    return z.array(z.object({
      host: name, registrable_domain: name.nullish(), registered: z.boolean().nullable(),
      status: z.enum(['registered', 'not_registered', 'unknown', 'invalid']), error: z.string().nullish(),
    })).parse(response.data.results).map(row => {
      if (row.status === 'invalid' || row.error || !row.registrable_domain ||
          normalizeDomain(row.host) !== normalizeDomain(row.registrable_domain)) {
        return result(row.host, 'failed', 'indexed', 'Registration lookup failed');
      }
      // The service also labels DNS delegation alone as registered.
      return result(row.host, 'unknown', response.cached ? 'indexed' : 'dns',
        row.registered && row.status === 'registered' ? 'Record or delegation present' : 'No conclusive registry check');
    });
  },
  async suggest(query, tlds, limit) {
    const response = await trip('domain-name-ideas', { ...tripKeywords(query, tlds), count: Math.min(60, limit) });
    return z.array(z.object({ domain: name, availability: z.string() })).parse(response.data.results)
      .filter(r => r.availability !== 'registered').map(r => r.domain);
  },
  async resale(query, tlds, limit) {
    const response = await trip('expiring-domain-finder', tripKeywords(query, tlds));
    return z.array(z.object({ domain: name, registered: z.boolean().nullable(), expiring: z.boolean() }))
      .parse(response.data.results).filter(r => r.registered && r.expiring).slice(0, limit)
      .map(r => ({ domain: r.domain, kind: 'Expiring within 30 days, sale unconfirmed' }));
  },
});
