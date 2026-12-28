import { z } from 'zod';
import { normalizeDomain, normalizeTld } from '../domain-utils.js';
import { json, readText, request } from '../http.js';
import { defineProvider, money, result, type SearchProvider } from './base.js';
import { knipp } from './hosts-jn1/knipp.js';

// WHC Public API 1.0.0. Keep each token local to one operation and never
// request billing or account records to resolve proprietary currency IDs.
const root = 'https://napi.whc.ca/public';
const auth = z.object({ token_type: z.literal('Bearer'), token: z.string().min(1).max(8192) });
async function whcGet(path: (id: number) => string, params?: Record<string, string>) {
  const client = process.env.WHC_CLIENT_ID;
  if (!client || !/^[1-9]\d*$/.test(client) || !Number.isSafeInteger(Number(client))) {
    throw new Error('Invalid client ID');
  }
  const id = Number(client);
  const authorization = await request(root + '/authorize', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_api_key: process.env.WHC_API_KEY, client_id: id }),
  }, [], { retry: false });
  const { token } = auth.parse(JSON.parse(await readText(authorization)));
  const url = new URL(root + path(id));
  if (params) url.search = new URLSearchParams(params).toString();
  return json(url, { headers: { authorization: 'Bearer ' + token } });
}

const currencyId = z.number().int().positive().safe();
const currencyNote = (id: number) => 'WHC currency ID ' + id + '. ISO code unspecified. Taxes excluded.';
const availability = z.object({ result: z.object({
  domainName: z.string(), status: z.enum(['available', 'not available', 'unknown', 'invalid', 'not supported', 'error']),
  purchasable: z.boolean().optional(), premium: z.boolean().nullish(), currency: currencyId.optional(),
  purchaseType: z.string().optional(), purchasePrice: z.number().nullish(), renewalPrice: z.number().nullish(),
}) });
const suggestions = z.object({ results: z.array(z.object({ domainName: z.string() })).max(101) });
const prices = z.object({
  tld: z.string(), currency_id: currencyId,
  pricing: z.object({ register: z.number().nullish(), renew: z.number().nullish(), transfer: z.number().nullish() }),
});

const whc = defineProvider({
  id: 'whc', name: 'Web Hosting Canada', upstream: 'whc',
  credentials: ['WHC_CLIENT_ID', 'WHC_API_KEY'], batchSize: 1, explicitOnly: true, bulk: false,
  quotes: true, concurrency: 1, maxRequests: 4,
  rateLimits: [{ units: 'requests', limit: 12, windowMs: 60_000 }],
  notes: [
    'WHC service provisioning only. No harvesting, mass checks, API redistribution or drop-catching.',
    'Currency ID is account-specific and never ranked as an ISO currency. Suggestions need an explicit follow-up check.',
  ],
  async check([domain]) {
    const data = await whcGet(id => '/domains/' + id + '/check-availability', { domain });
    const row = availability.parse(data).result;
    if (normalizeDomain(row.domainName) !== domain ||
        (row.purchasable !== undefined && row.purchasable !== (row.status === 'available'))) {
      throw new Error('Inconsistent WHC response');
    }
    switch (row.status) {
      case 'invalid':
      case 'not supported': return [result(domain, 'unsupported', 'registrar', 'Name or extension not supported by WHC')];
      case 'error': return [result(domain, 'failed', 'registrar', 'WHC check failed')];
      case 'unknown': return [result(domain, 'unknown', 'registrar', 'WHC received no definitive registry answer')];
      case 'not available': return [result(domain, 'registered', 'registry', 'WHC reports a registered name')];
      case 'available': {
        const registrationCost = money(row.purchasePrice);
        const renewalCost = money(row.renewalPrice);
        const quote = row.purchaseType === 'registration' && row.currency !== undefined &&
          (registrationCost !== undefined || renewalCost !== undefined) ? {
            currency: 'UNKNOWN', exact: row.premium != null, premium: row.premium ?? undefined,
            registrationCost, renewalCost, minimumRegistrationYears: 1, note: currencyNote(row.currency),
          } : undefined;
        return [result(domain, row.premium ? 'premium' : 'available', 'registry',
          row.premium == null ? 'Available at WHC. Premium status unresolved.' : 'WHC reports availability.', quote)];
      }
    }
  },
  async estimate(tld) {
    const row = prices.parse(await whcGet(id => '/pricing/' + id + '/' + tld));
    if (normalizeTld(row.tld) !== tld) throw new Error('WHC pricing suffix mismatch');
    const registrationCost = money(row.pricing.register);
    const renewalCost = money(row.pricing.renew);
    const transferCost = money(row.pricing.transfer);
    if ([registrationCost, renewalCost, transferCost].every(v => v === undefined)) return null;
    return { currency: 'UNKNOWN', registrationCost, renewalCost, transferCost, note: currencyNote(row.currency_id) };
  },
  async suggest(query, _tlds, limit) {
    const data = await whcGet(id => '/domains/' + id + '/suggestions', {
      domain: query, 'max-results': String(Math.min(limit, 100)),
    });
    return suggestions.parse(data).results.map(item => item.domainName);
  },
});

// Mxin documents only the outer shape of its aggregated Tencent and Alibaba
// offers. Do not infer a currency, price or registry result from their contents.
const aggregate = z.object({ code: z.literal(0), data: z.object({
  domain: z.string(), tencent: z.array(z.unknown()), aliyun: z.array(z.unknown()),
  offers: z.array(z.unknown()), best: z.record(z.unknown()).nullable(),
}) });
const mxin = defineProvider({
  id: 'mxin', name: '铭心の接口', upstream: 'tencent-cloud+alibaba-cloud',
  credentials: [], batchSize: 1, explicitOnly: true, bulk: false, maxRequests: 1,
  notes: ['Aggregate offer indication only. Mxin may send the name to Tencent Cloud and Alibaba Cloud.'],
  async check([domain]) {
    const url = new URL('https://api.mxin.me/api/v1/domain/check');
    url.searchParams.set('domain', domain);
    const { data } = aggregate.parse(await json(url));
    if (normalizeDomain(data.domain) !== domain ||
        (data.best && (!Object.keys(data.best).length || !data.offers.length))) {
      throw new Error('Inconsistent Mxin response');
    }
    return [data.best
      ? result(domain, 'available', 'registrar', 'Mxin reports a registrable offer. Registry confirmation required.')
      : result(domain, 'unknown', 'registrar', 'Mxin returned no eligible offer.')];
  },
});

export const providers: SearchProvider[] = [whc, mxin, knipp];
