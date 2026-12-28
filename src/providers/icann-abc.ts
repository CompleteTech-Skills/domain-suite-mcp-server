import { z } from 'zod';
import { TtlCache } from '../cache.js';
import { splitDomain } from '../domain-utils.js';
import { json } from '../http.js';
import { defineProvider, money, result, type SearchProvider } from './base.js';
import { ascio, ascioBatch } from './icann-abc/ascio.js';
import { bookmyname } from './icann-abc/bookmyname.js';
import { certping, zero } from './icann-abc/discovery.js';

const cdmon = defineProvider({
  id: 'cdmon', name: 'cdmon', upstream: 'cdmon', credentials: ['CDMON_API_KEY'], batchSize: 1,
  concurrency: 1, minIntervalMs: 335,
  rateLimits: [{ units: 'requests', limit: 10_000, windowMs: 86_400_000 }],
  async check([domain]) {
    const reply = await json('https://api-domains.cdmon.services/api-domains/check', {
      method: 'POST', headers: { apikey: process.env.CDMON_API_KEY!, 'Content-Type': 'application/json' },
      body: JSON.stringify({ data: { domain } }),
    });
    const value = reply?.data?.result?.available;
    if (reply?.status !== 'ok' || typeof value !== 'boolean') throw new Error('Invalid cdmon check');
    return [result(domain, value ? 'available' : 'unavailable', 'registrar',
      'cdmon availability response. Registry freshness is unspecified.')];
  },
});

async function begetRead(method: 'getZoneList' | 'checkDomainToRegister', input?: object) {
  const body = new URLSearchParams({
    login: process.env.BEGET_LOGIN!, passwd: process.env.BEGET_API_PASSWORD!,
    input_format: 'json', output_format: 'json',
  });
  if (input) body.set('input_data', JSON.stringify(input));
  const data = await json('https://api.beget.com/api/domain/' + method, { method: 'POST', body });
  if (data?.status !== 'success' || data.answer?.status !== 'success') throw new Error('Beget lookup failed');
  return data.answer.result as unknown;
}

const zone = z.object({
  zone: z.string(), id: z.coerce.number().int().positive(), is_idn: z.string().optional(),
  price: z.unknown(), price_renew: z.unknown(),
});
const zones = new TtlCache<z.infer<typeof zone>[]>(0);
async function lookup(tld: string) {
  const rows = await zones.getOrLoad('zones', async () => z.array(zone).parse(await begetRead('getZoneList')));
  return rows.find(row => row.zone.toLowerCase() === tld);
}

const beget = defineProvider({
  id: 'beget', name: 'Beget', upstream: 'beget', credentials: ['BEGET_LOGIN', 'BEGET_API_PASSWORD'],
  batchSize: 1, quotes: true,
  notes: ['WHOIS-based check. API output does not identify the account currency.'],
  async check([domain]) {
    const { sld, tld } = splitDomain(domain);
    const availableZone = await lookup(tld);
    if (!availableZone || (sld.startsWith('xn--') && availableZone.is_idn !== '1')) {
      return [result(domain, 'unsupported', 'registrar', 'Unsupported zone or IDN.')];
    }
    const offer = z.object({
      may_be_registered: z.boolean(), in_system: z.boolean(),
      pay_type: z.enum(['money', 'bonus_domain']).nullable(), price: z.unknown(),
    }).parse(await begetRead('checkDomainToRegister', { hostname: sld, zone_id: availableZone.id, period: 1 }));
    if (!offer.may_be_registered || offer.in_system) {
      return [result(domain, 'unavailable', 'whois', 'Beget cannot register this name.')];
    }
    if (!offer.pay_type) return [result(domain, 'restricted', 'registrar', 'No eligible payment type.')];
    return [result(domain, 'unknown', 'whois', 'Beget reports eligibility based on WHOIS only.', {
      currency: 'UNKNOWN', registrationCost: money(offer.price), minimumRegistrationYears: 1,
      promotion: offer.pay_type === 'bonus_domain' ? 'Account bonus domain' : undefined,
    })];
  },
  async estimate(tld) {
    const entry = await lookup(tld);
    return entry ? {
      currency: 'UNKNOWN', registrationCost: money(entry.price), renewalCost: money(entry.price_renew),
      note: 'Non-IDN zone tariff in account currency.',
    } : null;
  },
});

// The OpenAPI server uses its own origin. Pass exact names, never the unbounded
// "slds" variant which expands to every supported extension.
const comlaude = defineProvider({
  id: 'comlaude', name: 'Com Laude', upstream: 'comlaude', credentials: ['COMLAUDE_TOKEN'],
  batchSize: 1000, notes: ['DNS delegation only. No registry availability assertion.'],
  async check(domains) {
    const response = await json('https://api.comlaude.com/domains/check', {
      method: 'POST', headers: {
        Authorization: 'Bearer ' + process.env.COMLAUDE_TOKEN!, 'Content-Type': 'application/json',
      }, body: JSON.stringify({ domain_names: domains }),
    });
    const envelope = z.object({
      errors: z.array(z.unknown()).max(0).optional(), status_code: z.literal(200).optional(),
      data: z.array(z.unknown()),
    }).parse(response);
    const item = z.object({ domain: z.string(), status: z.enum(['available', 'taken', 'undetermined']) });
    return envelope.data.flatMap(raw => {
      const row = item.safeParse(raw);
      if (!row.success) return [];
      const detail = { available: 'No DNS delegation observed.', taken: 'DNS delegation observed.',
        undetermined: 'DNS result inconclusive.' };
      return [result(row.data.domain, 'unknown', 'dns', detail[row.data.status])];
    });
  },
});

export const providers: SearchProvider[] = [ascio, ascioBatch, beget, bookmyname, cdmon, certping, comlaude, zero];
