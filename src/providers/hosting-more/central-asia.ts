import { z } from 'zod';
import { normalizeDomain, splitDomain } from '../../domain-utils.js';
import { json, reportPartial } from '../../http.js';
import { defineProvider, money, result, type SearchProvider } from '../base.js';

const allDomains = defineProvider({
  id: 'alldomains-uz', name: 'AllDomains.uz', upstream: 'alldomains-uz',
  credentials: ['ALLDOMAINS_UZ_TOKEN'], batchSize: 1,
  async check([domain]) {
    const { sld, tld } = splitDomain(domain);
    const token = Buffer.from('client:' + process.env.ALLDOMAINS_UZ_TOKEN!).toString('base64');
    const data = await json('https://alldomains.uz/api/client/servicedomain/check', {
      method: 'POST', headers: { authorization: 'Basic ' + token, 'content-type': 'application/json' },
      body: JSON.stringify({ sld, tld: '.' + tld }),
    });
    if (data?.result === true && data.error === null) {
      return [result(domain, 'available', 'registrar', 'Registrar reports availability. Registry freshness unknown.')];
    }
    if (data?.result === null && data.error?.code === 9999 && data.error.message === 'Domain is not available.') {
      return [result(domain, 'unavailable', 'registrar', 'Registrar reports unavailable.')];
    }
    return [result(domain, 'failed', 'registrar', 'Unexpected AllDomains response.')];
  },
});

const check = z.object({
  domain: z.string(), tld: z.string(), available: z.boolean(), reason: z.string().nullable(),
});

function psCloud(region: 'kz' | 'uz'): SearchProvider {
  const key = 'PSCLOUD_' + region.toUpperCase() + '_TOKEN';
  const host = region === 'kz' ? 'console.ps.kz' : 'console.pscloud.uz';
  return defineProvider({
    id: 'pscloud-' + region, name: 'PS Cloud ' + region.toUpperCase(), upstream: 'pscloud',
    credentials: [key], batchSize: region === 'kz' ? 5 : 3,
    async check(domains) {
      // The published examples specify literal input, but no GraphQL input type.
      // Only JSON-encoded, validated A-labels can reach the query.
      const names = domains.map(normalizeDomain);
      const query = 'query { domains { domain { checkDomains(input: { domains: ' +
        JSON.stringify(names) + ' }) { domain tld available reason } } } }';
      const payload = await json('https://' + host + '/domains/graphql', {
        method: 'POST', headers: { 'X-User-Token': process.env[key]!, 'Content-Type': 'application/json' },
        body: JSON.stringify({ query }),
      });
      if (payload?.errors && (!Array.isArray(payload.errors) || payload.errors.length)) {
        throw new Error('GraphQL error');
      }
      const rows: unknown = payload?.data?.domains?.domain?.checkDomains;
      if (!Array.isArray(rows)) throw new Error('Missing PS Cloud results');
      return rows.flatMap(row => {
        const parsed = check.safeParse(row);
        if (!parsed.success) return [];
        const { domain, tld, available, reason } = parsed.data;
        let name;
        try { name = normalizeDomain(domain); } catch { return []; }
        if (!names.includes(name)) return [];
        if (available && reason === null && tld.toLowerCase() === splitDomain(name).tld) {
          return [result(name, 'available', 'registry', 'PS Cloud registry availability check.')];
        }
        if (!available) {
          switch (reason) {
            case 'DOMAIN_EXISTS': return [result(name, 'registered', 'registry', 'Domain exists.')];
            case 'DOMAIN_IS_PREMIUM': return [result(name, 'unknown', 'registrar', 'Premium name requires sales review.')];
            case 'TLD_NOT_AVAILABLE': return [result(name, 'unsupported', 'registrar', 'Extension unavailable via API.')];
            case 'WRONG_DOMAIN_NAME': return [result(name, 'restricted', 'registrar', 'Name violates registrar policy.')];
          }
        }
        return [result(name, 'failed', 'registry', 'Registry check failed or fields disagree.')];
      });
    },
  });
}

function cents(value: unknown) {
  const n = money(value);
  return n !== undefined && Number.isSafeInteger(n) ? n / 100 : undefined;
}

const orax = defineProvider({
  id: 'orax', name: 'ORAX', upstream: 'orax', credentials: [], batchSize: 1,
  rateLimits: [{ units: 'requests', limit: 90, windowMs: 60_000 }],
  async check([domain]) {
    const body = await json('https://orax.uz/api/v1/domains/check?' + new URLSearchParams({ domain }));
    const data = body && typeof body === 'object' && Object.hasOwn(body, 'data') ? body.data : body;
    if (data?.domain !== undefined && normalizeDomain(data.domain) !== domain) return [];
    const available = typeof data === 'object' && data !== null ? data.available : data;
    if (body?.error || body?.success === false || !(typeof available === 'boolean' || available === null)) {
      return [result(domain, 'failed', 'whois', 'Invalid WHOIS response.')];
    }
    return [available === false
      ? result(domain, 'unavailable', 'whois', 'WHOIS reports unavailable.')
      : result(domain, 'unknown', 'whois', available === true
        ? 'WHOIS cannot confirm registrability.' : 'Inconclusive WHOIS lookup.')];
  },
  async estimate(tld) {
    // The retail catalog is paginated. Never follow a URL supplied by a result.
    for (let page = 1; page <= 5; page++) {
      const body = await json('https://orax.uz/api/v1/domains/tlds?per_page=50&page=' + page);
      if (!Array.isArray(body?.data)) throw new Error('Invalid ORAX catalog');
      const row = body.data.find((x: unknown) =>
        typeof x === 'object' && x !== null && 'tld' in x && x.tld === tld);
      if (row) {
        const registrationCost = cents(row.register?.usd_cents);
        if (registrationCost === undefined) return null;
        return { currency: 'USD', registrationCost, renewalCost: cents(row.renew?.usd_cents),
          note: 'Retail TLD price from ORAX (USD cents).' };
      }
      if (!Number.isInteger(body.meta?.last_page) || body.meta.last_page <= page) return null;
    }
    reportPartial('ORAX catalog page limit reached.');
    return null;
  },
});

// The separate PS.kz reseller interface uses its own API login. Never use
// account passwords or the GraphQL token. Documented GET parameters may be
// visible to the service, so restrict these calls to the two pinned operations.
async function kzRead(operation: 'domain-check' | 'get-prices', domains?: string[]) {
  const params = new URLSearchParams({
    username: process.env.PSCLOUD_KZ_API_USER!, password: process.env.PSCLOUD_KZ_API_PASSWORD!,
    input_format: 'json', output_format: 'json',
  });
  if (domains) params.set('input_data', JSON.stringify({ dname: domains }));
  const payload = await json('https://api.ps.kz/kzdomain/' + operation + '?' + params);
  if (payload?.result !== 'success') throw new Error('PS.kz reseller lookup failed');
  return z.record(z.unknown()).parse(payload.answer);
}

const kzReseller = defineProvider({
  id: 'pscloud-kz-rpc', name: 'PS.kz reseller API', upstream: 'pscloud',
  credentials: ['PSCLOUD_KZ_API_USER', 'PSCLOUD_KZ_API_PASSWORD'], batchSize: 5,
  notes: ['Separate API login required. Credentials in HTTPS query parameters.'],
  async check(domains) {
    const local = domains.filter(name => name.endsWith('.kz'));
    const other = domains.filter(name => !name.endsWith('.kz')).map(domain =>
      result(domain, 'unsupported', 'registrar', 'PS.kz reseller checks require a .kz name.'));
    if (!local.length) return other;
    const payload = await kzRead('domain-check', local);
    const schema = z.object({
      dname: z.string(), result: z.enum(['Available', 'error']), error_code: z.string().optional(),
    });
    const checks = z.array(z.unknown()).parse(payload.domains).flatMap(item => {
      const row = schema.safeParse(item);
      if (!row.success) return [];
      const { dname, error_code } = row.data;
      if (row.data.result === 'Available' && !error_code) {
        return [result(dname, 'available', 'registrar', 'PS.kz reports available. Registry freshness unknown.')];
      }
      switch (error_code) {
        case 'DOMAIN_ALREADY_EXISTS': return [result(dname, 'registered', 'registrar', 'Domain exists.')];
        case 'DOMAIN_BAD_TLD': return [result(dname, 'unsupported', 'registrar', 'Unsupported suffix.')];
        case 'DOMAIN_BAD_NAME':
        case 'DOMAIN_INVALID_LENGTH': return [result(dname, 'restricted', 'registrar', 'Invalid name at registrar.')];
        case 'DOMAIN_NOT_AVAILABLE': return [result(dname, 'unavailable', 'registrar', 'PS.kz reports unavailable.')];
        default: return [result(dname, 'failed', 'registrar', 'Invalid PS.kz result.')];
      }
    });
    return [...checks, ...other];
  },
  async estimate(tld) {
    if (tld !== 'kz' && !tld.endsWith('.kz')) return null;
    const prices = await kzRead('get-prices');
    const zone = z.object({
      name: z.string(), reg: z.object({ price: z.unknown(), min_period: z.unknown() }),
      renew: z.object({ price: z.unknown() }),
    });
    for (const item of Object.values(prices)) {
      const row = zone.safeParse(item);
      if (row.success && row.data.name === '.' + tld) {
        const registrationCost = money(row.data.reg.price);
        if (registrationCost === undefined) return null;
        return { currency: 'KZT', registrationCost, renewalCost: money(row.data.renew.price),
          minimumRegistrationYears: money(row.data.reg.min_period) };
      }
    }
    return null;
  },
});

export const centralAsia = [allDomains, psCloud('kz'), psCloud('uz'), orax, kzReseller];
