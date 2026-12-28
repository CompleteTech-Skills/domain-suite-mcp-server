import { z } from 'zod';
import { TtlCache } from '../../cache.js';
import { json } from '../../http.js';
import type { AvailabilityStatus, Price } from '../../types.js';
import { defineProvider, money, result } from '../base.js';

const yen = z.number().int().nonnegative().safe();
const xserverPrice = z.object({
  register: yen, renew: yen.nullish(), transfer: yen.nullish(), currency: z.literal('JPY'),
  campaign_applied: z.boolean(),
});
function price(row: z.infer<typeof xserverPrice>): Price {
  return {
    currency: row.currency, registrationCost: row.register, renewalCost: row.renew ?? undefined,
    transferCost: row.transfer ?? undefined, promotion: row.campaign_applied ? 'XServer campaign applied' : undefined,
    note: 'Includes tax. Registration is the first year and renewal is annual.',
  };
}

function get(path: 'check' | 'pricing', query: Record<string, string>) {
  return json('https://api.xserver.ne.jp/v1/domain/' + path + '?' + new URLSearchParams(query), {
    headers: { Authorization: 'Bearer ' + process.env.XSERVER_API_KEY },
  });
}

const reasons = new Map<string, AvailabilityStatus>([
  ['registered', 'registered'], ['unsupported_tld', 'unsupported'], ['invalid_name', 'unsupported'],
  ['external_conflict', 'restricted'], ['premium', 'restricted'],
]);
export const xserver = defineProvider({
  id: 'xserver', name: 'XServer Domain', upstream: 'xserver', credentials: ['XSERVER_API_KEY'], batchSize: 1, quotes: true,
  rateLimits: [{ units: 'requests', limit: 60, windowMs: 60_000 }, { units: 'requests', limit: 10_000, windowMs: 86_400_000 }],
  notes: ['Key requires the acquisition, transfer and renewal option even for read-only checks. Premium names cannot be acquired through the API.'],
  async check([domain]) {
    const row = z.object({
      domain_name: z.string(), available: z.boolean(), reason: z.string().nullish(),
      premium: z.boolean().optional(), prices: xserverPrice.nullish(),
    }).parse(await get('check', { domain_name: domain }));
    if (row.available && (row.reason || row.premium)) throw new Error('Contradictory XServer response');
    // The prices on registered domains are reference values, not new registration quotes.
    if (!row.available) {
      const status = reasons.get(row.reason ?? '') ?? 'unavailable';
      return [result(row.domain_name, status, 'registrar', row.reason === 'premium'
        ? 'Premium domains excluded from the API' : 'XServer reports unavailable')];
    }
    return [result(row.domain_name, 'available', 'registrar', 'XServer availability. Registry freshness unspecified.',
      row.prices ? { ...price(row.prices), premium: false } : undefined)];
  },
  async estimate(tld) {
    const { prices } = z.object({
      prices: z.array(xserverPrice.extend({ tld: z.string() })),
    }).parse(await get('pricing', { tld }));
    const row = prices.find(item => item.tld.toLowerCase().replace(/^\./, '') === tld);
    return row ? price(row) : null;
  },
});

// This published price file is public and shared across TLDs. Never send account
// credentials or search inputs. Coalesce concurrent downloads, with no persistence.
const priceFile = new TtlCache<Record<string, unknown>>(0);
export const hostingUkraine = defineProvider({
  id: 'hosting-ukraine', name: 'Hosting Ukraine', upstream: 'hosting-ukraine',
  credentials: ['HOSTING_UKRAINE_TOKEN'], batchSize: 1, publicEstimate: true,
  rateLimits: [{ units: 'requests', limit: 60, windowMs: 60_000 }],
  notes: ['Use IP restrictions. The adm.tools API token has broad account access. The public price file needs no token.'],
  async check([domain]) {
    const row = z.object({
      result: z.union([z.boolean(), z.literal(0), z.literal(1)]),
      response: z.union([z.record(z.unknown()), z.array(z.never())]), error: z.unknown(),
    }).parse(await json('https://adm.tools/action/domain/check/', {
      method: 'POST', headers: { Authorization: 'Bearer ' + process.env.HOSTING_UKRAINE_TOKEN },
      body: new URLSearchParams({ domain }),
    }));
    // HostingAPI::checkDomain treats result as the availability flag. False
    // also covers failed API requests, which cannot prove a registration.
    if (row.error || !row.result) return [result(domain, 'failed', 'registrar', 'No affirmative adm.tools result')];
    return [result(domain, 'available', 'registrar', 'Hosting Ukraine check. Registry freshness unspecified.')];
  },
  async estimate(tld) {
    const data = await priceFile.getOrLoad('public', async () => z.record(z.unknown()).parse(
      await json('https://www.ukraine.com.ua/action/domain/prices/')));
    if (!Object.hasOwn(data, tld)) return null;
    const prices = z.record(z.object({
      registration: z.unknown(), registration_promo: z.unknown(), renew: z.unknown(), transfer: z.unknown(),
    })).parse(data[tld]);
    return Object.entries(prices).flatMap(([currency, row]) => {
      const amount = money(row.registration);
      const promo = money(row.registration_promo);
      if (!/^[A-Z]{3}$/.test(currency) || amount === undefined) return [];
      return [{
        currency, reportedAmount: promo ?? amount, renewalTermCost: money(row.renew), transferCost: money(row.transfer),
        promotion: promo === undefined ? undefined : 'Promotional rate, regular price ' + amount + ' ' + currency,
        note: 'Hosting Ukraine catalog. Pricing file does not specify the term.',
      }];
    });
  },
});
