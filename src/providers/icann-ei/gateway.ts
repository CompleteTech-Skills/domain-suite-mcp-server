import { z } from 'zod';
import { normalizeDomain, normalizeTld } from '../../domain-utils.js';
import { json } from '../../http.js';
import type { Price } from '../../types.js';
import { defineProvider, result } from '../base.js';

const root = 'https://api.gatewaysrs.com';
const headers = () => ({
  Authorization: 'Bearer ' + process.env.GATEWAY_SRS_TOKEN,
  'Content-Type': 'application/json', Accept: 'application/json',
});

// RegistryAPI returns EPP charge or fee extensions, sometimes both. The
// vendor SDK compares and adds amounts in millionths of the major unit.
const decimal = z.union([z.string(), z.number()]).transform(value => {
  const parts = /^(\d{1,10})(?:\.(\d{1,6})0*)?$/.exec(String(value));
  if (!parts) throw new Error('Invalid Gateway amount');
  return BigInt(parts[1] + (parts[2] ?? '').padEnd(6, '0'));
});
const currency = z.string().regex(/^[A-Z]{3}$/);
const amount = (value?: bigint) => value === undefined ? undefined : Number(value) / 1_000_000;
const actions = ['create', 'renew', 'transfer'] as const;
const responseSchema = z.object({
  results: z.array(z.object({
    name: z.string(), avail: z.union([z.number().int(), z.string().regex(/^\d+$/)]),
    reason: z.string().nullish(),
  })).length(1),
  charge: z.object({
    category: z.string().min(1), currency: currency.optional(),
    action: z.object({ create: decimal.optional(), renew: decimal.optional(), transfer: decimal.optional() }),
  }).nullish(),
  fee_commands: z.array(z.object({
    name: z.string().optional(), command: z.string(), class: z.string().optional(), currency,
    fees: z.array(z.union([decimal, z.object({ '#text': decimal })])).nonempty(),
  })).nullish(),
});

function pricing(data: z.infer<typeof responseSchema>, domain: string): Price | undefined {
  const amounts = { ...data.charge?.action };
  // The module's fallback consults account balances. Never request financial
  // account data to fill in a currency absent from the actual quote.
  let code = data.charge ? data.charge.currency ?? 'UNKNOWN' : undefined;
  let premium = data.charge ? data.charge.category.toLowerCase() !== 'standard' : false;
  const seen = new Set<string>();
  for (const fee of data.fee_commands ?? []) {
    const action = actions.find(a => a === fee.command);
    if (!action) continue;
    if (fee.name !== undefined && normalizeDomain(fee.name) !== domain) throw new Error('Unmatched Gateway fee');
    const total = fee.fees.reduce<bigint>((sum, row) => sum + (typeof row === 'bigint' ? row : row['#text']), 0n);
    if (seen.has(action) || (code && fee.currency !== code) ||
        (amounts[action] !== undefined && amounts[action] !== total)) throw new Error('Conflicting Gateway fees');
    seen.add(action);
    code = fee.currency;
    amounts[action] = total;
    premium ||= !!fee.class && fee.class.toLowerCase() !== 'standard';
  }
  if (!code) return;
  return {
    currency: code, premium, minimumRegistrationYears: 1,
    registrationCost: amount(amounts.create), renewalCost: amount(amounts.renew), transferCost: amount(amounts.transfer),
  };
}

export const gatewaySrs = defineProvider({
  id: 'gateway-srs', name: 'Gateway SRS', upstream: 'gateway-srs',
  credentials: ['GATEWAY_SRS_TOKEN'], batchSize: 1, quotes: true, concurrency: 1,
  notes: ['Requires a portal-issued API-user JWT. Currency-less charge extensions are unranked.'],
  async check([domain]) {
    const data = responseSchema.parse(await json(root + '/api/registry/domains/check/', {
      method: 'POST', headers: headers(), body: JSON.stringify({ name: domain }),
    }));
    const [row] = data.results;
    if (normalizeDomain(row.name) !== domain) throw new Error('Unmatched Gateway result');
    const reason = row.reason?.trim().toLowerCase();
    const quote = pricing(data, domain);
    const taken = reason === 'in use' || reason === 'domain exists';
    const reserved = reason?.includes('domain reserved');
    if (String(row.avail) === '1' && !taken && (!reserved || quote?.premium)) {
      return [result(domain, quote?.premium ? 'premium' : 'available', 'registry', 'Gateway RegistryAPI check', quote)];
    }
    const status = String(row.avail) !== '0' ? 'unknown' : taken ? 'registered' : reserved ? 'reserved' : 'unknown';
    return [result(domain, status, 'registry', 'Gateway RegistryAPI check')];
  },
  async estimate(tld) {
    const suffix = normalizeTld(tld);
    const data = await json(root + '/portal/billing/pricelist-current/?tld=' + encodeURIComponent(suffix) +
      '&fetch_all=true', { headers: headers() });
    if (!Array.isArray(data?.results) || (data.count != null && Number(data.count) !== data.results.length)) {
      throw new Error('Incomplete Gateway price list');
    }
    let code: string | undefined;
    const prices = new Map<string, bigint>();
    for (const row of data.results) {
      if (row?.tld !== suffix || !['new', 'renew', 'transfer'].includes(row.action) ||
          row.product_code !== suffix + '_' + row.action) continue;
      if (prices.has(row.action) || (code && code !== row.currency)) throw new Error('Conflicting Gateway prices');
      code = currency.parse(row.currency);
      prices.set(row.action, decimal.parse(row.price));
    }
    if (!prices.has('new') || !code) return null;
    return {
      currency: code, minimumRegistrationYears: 1, registrationCost: amount(prices.get('new')),
      renewalCost: amount(prices.get('renew')), transferCost: amount(prices.get('transfer')),
    };
  },
});
