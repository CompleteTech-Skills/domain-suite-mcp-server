import { z } from 'zod';
import { normalizeDomain, splitDomain } from '../../domain-utils.js';
import { json } from '../../http.js';
import { defineProvider, money, result, type CheckResult, type SearchProvider } from '../base.js';

const state = z.object({
  domain: z.string().nullable(),
  state: z.enum(['available', 'taken', 'unknown', 'invalid']),
  reason: z.string().nullable(),
  price: z.object({
    currency: z.literal('NOK'),
    amountIncVatMinor: z.number().int().nonnegative().safe(),
  }).nullable(),
});
const entry = state.extend({ query: z.string(), alternatives: z.array(z.unknown()) });
async function search(names: string[], tlds: string[]) {
  const body = await json('https://gethosted.no/api/v1/domains/search', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ names, endings: tlds.map(tld => '.' + tld) }),
  });
  if (!Array.isArray(body?.results)) throw new Error('Missing GetHosted rows');
  return (body.results as unknown[]).flatMap(item => {
    const row = entry.safeParse(item);
    return row.success && names.includes(row.data.query) ? [row.data] : [];
  });
}

const getHosted = defineProvider({
  id: 'gethosted', name: 'GetHosted', upstream: 'gethosted',
  credentials: [], batchSize: 10, quotes: true, suggestCost: true,
  async check(domains) {
    // Prevent the service from expanding the lookup into its default list of endings.
    const rows = await search(domains, [...new Set(domains.map(name => splitDomain(name).tld))]);
    return rows.flatMap(({ query, domain, state, price, reason }): CheckResult[] => {
      if (domain !== null) {
        try { if (normalizeDomain(domain) !== query) return []; } catch { return []; }
      }
      if (state === 'available' && reason === null && domain) {
        return [result(query, 'available', 'registry', 'GetHosted registry check.', price ? {
          currency: 'NOK', registrationCost: price.amountIncVatMinor / 100,
          minimumRegistrationYears: 1, premium: false,
          note: 'Includes Norwegian VAT. Tax at checkout depends on buyer country.',
        } : undefined)];
      }
      if (state === 'taken' && reason === 'REGISTERED' && domain) {
        return [result(query, 'registered', 'registry', 'Domain already registered.')];
      }
      if (reason === 'UNSUPPORTED_SUFFIX') return [result(query, 'unsupported', 'registrar', 'Unsupported suffix.')];
      if (reason === 'PREMIUM') return [result(query, 'unknown', 'registrar', 'Premium names unavailable at GetHosted.')];
      if (state === 'invalid') return [result(query, 'restricted', 'registrar', 'Registrar rejected name.')];
      return [result(query, 'failed', 'registry', 'No usable registry response.')];
    });
  },
  async estimate(tld) {
    const catalog = z.object({ products: z.array(z.unknown()) }).parse(
      await json('https://gethosted.no/api/v1/products'));
    const product = z.object({ id: z.string(), unit: z.literal('year'), price: state.shape.price });
    for (const item of catalog.products) {
      const row = product.safeParse(item);
      if (row.success && row.data.id === 'domain-' + tld + '-yearly' && row.data.price) {
        return { currency: 'NOK', registrationCost: row.data.price.amountIncVatMinor / 100,
          note: 'Catalog price per year including Norwegian VAT.' };
      }
    }
    return null;
  },
  async suggest(query, tlds, limit) {
    // A single stem plus requested endings is the supported alternative-name query.
    const stem = query.trim().replace(/\s+/g, '');
    if (!stem || !tlds.length) return [];
    const name = normalizeDomain(stem + '.' + tlds[0]);
    const rows = await search([name], tlds);
    return rows.flatMap(row => [row, ...row.alternatives].flatMap(item => {
      const parsed = state.safeParse(item);
      return parsed.success && parsed.data.state === 'available' && parsed.data.domain
        ? [parsed.data.domain] : [];
    })).slice(0, limit);
  },
});

// Both publishers document this protocol. The keys, destinations, offers and
// enabled commands stay separate. Never deserialize PHP data returned in error.
const panels: SearchProvider[] = [
  { id: 'megahost-kz', name: 'Megahost Kazakhstan', url: 'https://billing.megahost.kz/api.php', env: 'MEGAHOST_KZ' },
  { id: 'rootpanel', name: 'RootPanel', url: 'https://billing.rootpanel.net/api.php', env: 'ROOTPANEL' },
].map(({ id, name, url, env }) => {
  const credentials = [env + '_LOGIN', env + '_API_KEY'];
  async function read(command: 'checkDomain' | 'getAvailZones', domain?: string) {
    const body = new URLSearchParams({
      login: process.env[credentials[0]]!, apikey: process.env[credentials[1]]!,
      json: '1', command, ...(domain ? { domain } : {}),
    });
    const response = await json(url, { method: 'POST', body });
    if (response?.status !== 'SUCCESS') throw new Error('Unsuccessful domain lookup');
    return response;
  }
  const catalog = id === 'rootpanel' ? async (tld: string) => {
    const response = await read('getAvailZones');
    const zones = Array.isArray(response.zones) ? response.zones :
      Object.values(z.record(z.unknown()).parse(response.zones));
    const zone = z.object({
      zone: z.string(), currency: z.string().regex(/^[A-Z]{3}$/),
      regcost: z.unknown(), renewcost: z.unknown(), transfercost: z.unknown(), regperiod: z.unknown(),
    });
    return zones.flatMap((item: unknown) => {
      const row = zone.safeParse(item);
      if (!row.success || row.data.zone.replace(/^\./, '').toLowerCase() !== tld) return [];
      const { currency, regcost, renewcost, transfercost, regperiod } = row.data;
      const reportedAmount = money(regcost);
      if (reportedAmount === undefined) return [];
      // A list of allowed periods alone does not establish the unit of the rate.
      return [{ currency, ...(money(regperiod) === 1 ? { registrationCost: reportedAmount } : { reportedAmount }),
        renewalTermCost: money(renewcost), transferCost: money(transfercost) }];
    });
  } : undefined;
  return defineProvider({
    id, name, upstream: id, credentials, batchSize: 1, estimate: catalog,
    async check([domain]) {
      const body = await read('checkDomain', domain);
      const status = String(body.avail);
      if (typeof body.domain !== 'string' || !['string', 'number'].includes(typeof body.avail) ||
          (status !== '0' && status !== '1')) return [];
      return [result(body.domain, status === '1' ? 'available' : 'unavailable', 'registrar',
        'Registrar availability check. Registry freshness unknown.')];
    },
  });
});

const piv = defineProvider({
  id: 'piv-day', name: 'piv.day', upstream: 'piv-day', credentials: ['PIV_DAY_API_KEY'],
  batchSize: 1, quotes: true,
  rateLimits: [{ units: 'requests', limit: 100, windowMs: 60_000 }],
  async check([domain]) {
    const response = await json('https://app.piv.day/api/v1/domains/search?' + new URLSearchParams({ q: domain }),
      { headers: { authorization: 'Bearer ' + process.env.PIV_DAY_API_KEY! } });
    const { data } = z.object({
      success: z.literal(true),
      data: z.object({
        domain: z.string(), available: z.boolean(), create_price: z.unknown(), renew_price: z.unknown(),
        currency: z.string().regex(/^[A-Z]{3}$/).optional(),
      }),
    }).parse(response);
    const amount = money(data.create_price);
    return [result(data.domain, data.available ? 'available' : 'unavailable', 'registrar',
      'Storefront result. Registry freshness unknown.', data.available && amount !== undefined ? {
        currency: data.currency ?? 'UNKNOWN', registrationCost: amount, renewalCost: money(data.renew_price),
      } : undefined)];
  },
});

export const retailers = [getHosted, ...panels, piv];
