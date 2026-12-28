import { z } from 'zod';
import { reportPartial } from '../../http.js';
import { defineProvider, money, result, type CheckResult } from '../base.js';
import { callMcp } from './client.js';

const namecheapPin = { id: 'namecheap-mcp', url: 'https://mcp.namecheap.com/mcp', tokenEnv: 'NAMECHEAP_MCP_TOKEN' };
const spaceshipPin = { id: 'spaceship-mcp', url: 'https://mcp.spaceship.com/mcp', tokenEnv: 'SPACESHIP_MCP_TOKEN' };

const amount = z.union([z.string(), z.number()]).transform(money);
const years = z.number().int().min(1).max(10);
const price = z.object({
  currency: z.literal('USD'), amount, pricedYears: years.optional(),
  icannFee: amount.optional(), isPremium: z.boolean(),
});
const availability = z.object({
  domain: z.string(), result: z.string(),
  minRegisterPeriodInYears: years.optional(),
  price: z.unknown(),
  premiumPricing: z.array(z.object({ operation: z.string(), price: amount, currency: z.string() })).optional(),
});

function checkRow(row: z.infer<typeof availability>): CheckResult {
  const { domain } = row;
  switch (row.result) {
    case 'taken':
      return result(domain, 'registered', 'registry', 'Reported registered.');
    case 'invalidDomainName':
    case 'tldNotSupported':
      return result(domain, 'unsupported', 'registry', 'Name or extension unsupported by this registrar.');
    case 'available': {
      const parsed = price.safeParse(row.price);
      const p = parsed.success ? parsed.data : undefined;
      const premium = p?.isPremium ?? Boolean(row.premiumPricing?.length);
      const cost = (op: string) => row.premiumPricing?.find(v => v.operation === op && v.currency === 'USD')?.price;
      // A two-year pricePerYear is an average. Never label it as a first-year
      // quote. Premium responses may omit the priced period altogether.
      return result(domain, premium ? 'premium' : 'available', 'registry',
        'Registrar confirmed availability with the registry.',
        p && p.amount !== undefined ? {
          currency: p.currency, premium,
          minimumRegistrationYears: p.pricedYears ?? row.minRegisterPeriodInYears,
          registrationCost: p.pricedYears === 1 ? p.amount : undefined,
          reportedAmount: p.amount,
          totalInitialCost: p.pricedYears ? p.amount : undefined,
          mandatoryFees: p.icannFee, feesIncluded: true,
          renewalCost: cost('renew'), transferCost: cost('transfer'),
          note: p.pricedYears ? 'Payable total includes any ICANN fee.' : 'Price supplied without a term.',
        } : undefined);
    }
    case 'checkTimedOut':
      return result(domain, 'failed', 'registry', 'Registrar check timed out.');
    default:
      return result(domain, 'failed', 'registry', 'Registry confirmation failed.');
  }
}

function check(pin: typeof namecheapPin) {
  return (domains: string[]) => callMcp({ ...pin, tool: 'domains_check_availability' }, { domains }, data => {
    const { results } = z.object({ results: z.array(z.unknown()).max(20) }).parse(data);
    return results.flatMap(value => {
      const parsed = availability.safeParse(value);
      if (parsed.success) return [checkRow(parsed.data)];
      reportPartial('Invalid registrar record.');
      return [];
    });
  });
}

export const namecheap = defineProvider({
  id: namecheapPin.id, name: 'Namecheap MCP', upstream: 'namecheap',
  credentials: [namecheapPin.tokenEnv], batchSize: 20, maxRequests: 24, quotes: true,
  requestsPerBatch: 8,
  notes: ['Requires a Namecheap MCP access token with read permission. XML API keys are not accepted here.'],
  check: check(namecheapPin),
});

const usd = z.object({ amount, currency: z.literal('USD') });
const market = z.object({ items: z.array(z.object({
  domain: z.string(), buyNow: z.boolean(), buyNowPrice: usd.nullish(), minOffer: usd.nullish(),
  leaseToOwn: z.object({ total: usd }).nullish(),
})).max(50) });

export const spaceship = defineProvider({
  id: spaceshipPin.id, name: 'Spaceship MCP', upstream: 'spaceship',
  credentials: [spaceshipPin.tokenEnv], batchSize: 20, maxRequests: 24, quotes: true,
  requestsPerBatch: 8,
  notes: ['Requires a Spaceship MCP access token with read permission. Listings search takes one keyword.'],
  check: check(spaceshipPin),
  async resale(query, tlds, limit) {
    if (!/^[^\s,;]{3,253}$/.test(query) || !/[\p{L}\p{N}]{3}/u.test(query)) {
      throw new Error('Expected one marketplace keyword');
    }
    return callMcp({ ...spaceshipPin, tool: 'marketplace_listings_search' }, {
      search: query, ...(tlds.length && tlds.length <= 10 ? { tlds } : {}), limit: Math.min(50, limit),
    }, data => market.parse(data).items.map(item => ({
      domain: item.domain, currency: 'USD',
      kind: item.buyNow ? 'buy now' : item.minOffer ? 'minimum offer' : 'lease to own',
      price: item.buyNow ? item.buyNowPrice?.amount : item.minOffer?.amount ?? item.leaseToOwn?.total.amount,
    })));
  },
});
