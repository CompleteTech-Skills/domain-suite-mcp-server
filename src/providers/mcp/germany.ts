import { z } from 'zod';
import { splitDomain } from '../../domain-utils.js';
import { json } from '../../http.js';
import { defineProvider, result } from '../base.js';
import { callMcp } from './client.js';

// Both registrars publish REST contracts for these reads. Their MCP servers
// also expose order operations, which are outside this adapter's scope.
const amount = z.number().nonnegative().finite();
const rocketCheck = z.object({
  domain: z.string(),
  status: z.enum(['frei', 'vergeben', 'premium', 'bereits_hier', 'nicht_im_angebot', 'fehler']),
  currency: z.literal('EUR').optional(),
  registration: z.unknown(), transfer: z.unknown(),
});
const gross = z.object({ gross: amount, renewalGross: amount.optional(), years: z.number().int().positive().optional() });
const status = {
  frei: ['unknown', 'Reported free. Registry freshness unspecified.'],
  vergeben: ['unavailable', 'Already assigned.'],
  bereits_hier: ['unavailable', 'Already managed by Rocketprovide.'],
  premium: ['unknown', 'Premium price. Confirm registration eligibility.'],
  nicht_im_angebot: ['unsupported', 'Extension outside this offer.'],
  fehler: ['failed', 'Registrar check failed.'],
} as const;

function parseRocket(raw: unknown) {
  const data = rocketCheck.parse(raw);
  const [kind, reason] = status[data.status];
  const registration = gross.safeParse(data.registration);
  const transfer = gross.safeParse(data.transfer);
  const price = registration.success && (data.status === 'frei' || data.status === 'premium') ? registration.data : undefined;
  return [result(data.domain, kind, 'registrar', reason, price || transfer.success ? {
    currency: 'EUR', reportedAmount: price?.gross, minimumRegistrationYears: price?.years,
    registrationCost: price?.years === 1 ? price.gross : undefined,
    totalInitialCost: price?.years ? price.gross : undefined,
    renewalCost: price?.renewalGross, transferCost: transfer.success ? transfer.data.gross : undefined,
    premium: data.status === 'premium', note: 'Gross EUR amounts for this account.',
  } : undefined)];
}

export const rocket = defineProvider({
  id: 'rocketprovide', name: 'Rocketprovide', upstream: 'rocketprovide', credentials: ['ROCKETPROVIDE_API_KEY'],
  batchSize: 1, quotes: true, rateLimits: [{ units: 'requests', limit: 120, windowMs: 60_000 }],
  notes: ['Active agency plan with read permission (lesen). Prices include applicable VAT.'],
  async check([domain]) {
    return parseRocket(await json('https://rocketprovide.com/api/v1/domains/check?' +
      new URLSearchParams({ domain }), { headers: { Authorization: 'Bearer ' + process.env.ROCKETPROVIDE_API_KEY } }));
  },
});

const rocketPin = {
  id: 'rocketprovide-mcp', tool: 'check_domain', url: 'https://rocketprovide.com/mcp', tokenEnv: 'ROCKETPROVIDE_MCP_TOKEN',
};
export const rocketMcp = defineProvider({
  id: rocketPin.id, name: 'Rocketprovide MCP', upstream: 'rocketprovide', credentials: [rocketPin.tokenEnv],
  batchSize: 1, quotes: true,
  notes: ['Customer OAuth access token with domains:read. Only the documented CheckResult shape is accepted.'],
  async check([domain]) {
    return callMcp(rocketPin, { domain }, parseRocket);
  },
});

const grossAmount = z.object({ price_gross: amount.optional() }).nullish();
const tariff = z.object({
  tld: z.string(), currency: z.string().regex(/^[A-Z]{3}$/),
  registration: grossAmount, transfer: grossAmount, renewal: grossAmount,
  registration_periods: z.array(z.object({ months: z.number().int().positive() })).optional(),
  before_discount: z.object({ registration: grossAmount }).optional(),
});
const hostworldCheck = z.object({
  error: z.null(),
  data: z.object({
    domain: z.string(), available: z.boolean(), status: z.enum(['free', 'taken']).optional(), prices: z.unknown(),
  }),
});
const hostworldPrices = z.object({ error: z.null(), data: z.array(z.unknown()) });

function tariffPrice(value: unknown, tld: string) {
  const parsed = tariff.safeParse(value);
  const p = parsed.success && parsed.data.tld === tld ? parsed.data : undefined;
  if (!p || p.registration?.price_gross === undefined) return null;
  const months = Math.min(...(p.registration_periods ?? []).map(period => period.months));
  const previous = p.before_discount?.registration?.price_gross;
  return {
    currency: p.currency, reportedAmount: p.registration.price_gross,
    minimumRegistrationYears: months % 12 === 0 ? months / 12 : undefined,
    renewalCost: p.renewal?.price_gross, transferCost: p.transfer?.price_gross,
    promotion: previous !== undefined && previous > p.registration.price_gross ? 'Account discount' : undefined,
    note: 'Gross tariff. Term factors and premium prices may change the total.',
  };
}

function customerApi(path: 'availability' | 'pricing', query: Record<string, string>) {
  return json('https://cp.hostworld.de/api/v1/domains/' + path + '?' + new URLSearchParams(query), {
    headers: { Authorization: 'Bearer ' + process.env.HOSTWORLD_API_TOKEN },
  });
}

export const hostworld = defineProvider({
  id: 'hostworld', name: 'hostworld.de', upstream: 'hostworld', credentials: ['HOSTWORLD_API_TOKEN'],
  batchSize: 1,
  notes: ['Customer read token. Tariffs include account discounts. Premium pricing unavailable.'],
  async check([name]) {
    const { data } = hostworldCheck.parse(await customerApi('availability', { name }));
    if (data.status && data.available !== (data.status === 'free')) throw new Error('Inconsistent availability');
    return [result(data.domain, data.available ? 'unknown' : 'unavailable', 'registrar',
      data.available ? 'Available for selection. Registry freshness unspecified.' : 'Taken, reserved or blocked.',
      tariffPrice(data.prices, splitDomain(name).tld) ?? undefined)];
  },
  async estimate(tld) {
    const { data } = hostworldPrices.parse(await customerApi('pricing', { tld }));
    return data.map(value => tariffPrice(value, tld)).find(Boolean) ?? null;
  },
});
