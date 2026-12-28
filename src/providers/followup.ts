import { z } from 'zod';
import { json, request, readText } from '../http.js';
import { defineProvider, money, result, type SearchProvider } from './base.js';
import { domai, domaiBasic } from './followup/domai.js';
import { udReselling } from './followup/ud.js';

const supportBase = 'https://portal.supporthost.com/api/v1/reseller/';
const supportAuth = () => ({
  Authorization: 'Bearer ' + process.env.SUPPORTHOST_TOKEN!, Accept: 'application/json',
});
const priceTable = z.array(z.object({ years: z.number().int().positive(), price: z.unknown() }));
const tldPrices = z.object({
  extension: z.string(), min_years: z.number().int().positive(),
  register: priceTable, renew: priceTable, transfer: priceTable,
});
const supporthost = defineProvider({
  id: 'supporthost', name: 'SupportHost', upstream: 'supporthost',
  credentials: ['SUPPORTHOST_TOKEN'], batchSize: 1, quotes: true,
  rateLimits: [{ units: 'requests', limit: 300, windowMs: 60_000 }],
  notes: ['Domains permission required. The service can reuse a check for two minutes. Prices exclude tax.'],
  async check([domain]) {
    const res = await request(supportBase + 'domains/check?name=' + encodeURIComponent(domain),
      { headers: supportAuth() }, [422]);
    const payload = JSON.parse(await readText(res));
    if (res.status === 422) {
      if (['tld_not_sellable', 'invalid_domain'].includes(payload?.error?.code)) {
        return [result(domain, 'unsupported', 'registrar', 'Not sellable with this account.')];
      }
      throw new Error('Invalid registrar request');
    }
    const row = z.object({
      name: z.string(), available: z.boolean().nullable(), currency: z.string(),
      min_years: z.number().int().positive(), register_price: z.unknown(), transfer_price: z.unknown(),
    }).parse(payload?.data);
    const total = money(row.register_price);
    // There is no timestamp to disambiguate a cached answer beyond our evidence horizon.
    return [result(row.name, row.available === null ? 'unknown' : row.available ? 'available' : 'unavailable',
      'registrar', 'Registrar check may be cached for up to two minutes.', row.available && total !== undefined ? {
        currency: row.currency, totalInitialCost: total, minimumRegistrationYears: row.min_years,
        registrationCost: row.min_years === 1 ? total : undefined, transferCost: money(row.transfer_price),
        note: 'Minimum term, net of tax.',
      } : undefined)];
  },
  async estimate(tld) {
    const body = await json(supportBase + 'pricing', { headers: supportAuth() });
    const table = z.object({ currency: z.string(), tlds: z.array(z.unknown()) }).parse(body?.data);
    const item = table.tlds.find(row => typeof row === 'object' && row !== null && 'extension' in row &&
      row.extension === '.' + tld);
    if (!item) return null;
    const row = tldPrices.parse(item);
    const rate = (list: typeof row.register, years: number) => money(list.find(x => x.years === years)?.price);
    return {
      currency: table.currency, minimumRegistrationYears: row.min_years, note: 'Catalog rates before tax.',
      registrationCost: rate(row.register, 1), totalInitialCost: rate(row.register, row.min_years),
      renewalCost: rate(row.renew, 1), renewalTermCost: rate(row.renew, row.min_years),
      transferCost: rate(row.transfer, row.min_years),
    };
  },
});

const shillings = (value: unknown) =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
const resellerTz = defineProvider({
  id: 'reseller-tz', name: 'reseller.co.tz', upstream: 'reseller-tz',
  credentials: ['RESELLER_TZ_API_KEY'], batchSize: 1, quotes: true, concurrency: 1, cacheMs: 10_000,
  notes: ['Server IP allowlisting required. Prices are whole Tanzanian shillings. Avoid repeated polling.'],
  async check([domain]) {
    const response = await json('https://reseller.co.tz/api/v1/domains/check', {
      method: 'POST', body: JSON.stringify({ domain_name: domain }),
      headers: { 'X-API-KEY': process.env.RESELLER_TZ_API_KEY!, 'Content-Type': 'application/json', Accept: 'application/json' },
    });
    const { data: row } = z.object({
      success: z.literal(true),
      data: z.object({
        domain_name: z.string(), available: z.boolean(), bookable: z.boolean(), reserved: z.boolean(),
        premium: z.boolean(), premium_sellable: z.boolean(),
        status: z.enum(['available', 'unavailable', 'premium', 'reserved']),
        price: z.object({ registration: z.unknown(), renewal: z.unknown(), transfer: z.unknown() }).nullish(),
      }),
    }).parse(response);
    const name = row.domain_name;
    if (row.available !== row.bookable || row.available && (row.reserved || ['reserved', 'unavailable'].includes(row.status))
        || !row.premium && row.status === 'premium' || !row.available && row.status === 'available') {
      return [result(name, 'failed', 'registry', 'Inconsistent ordering status.')];
    }
    if (row.reserved || row.status === 'reserved') return [result(name, 'reserved', 'registry', 'Registry reservation.')];
    if (row.premium && !row.premium_sellable) {
      return [result(name, 'restricted', 'registrar', 'Premium name cannot be ordered through this account.')];
    }
    if (!row.available) return [result(name, 'unavailable', 'registry', 'Unavailable for registration.')];
    const first = shillings(row.price?.registration);
    return [result(name, row.premium ? 'premium' : 'available', 'registry', 'Bookable registry check.',
      first !== undefined ? {
        currency: 'TZS', registrationCost: first, minimumRegistrationYears: 1, premium: row.premium,
        renewalCost: shillings(row.price?.renewal), transferCost: shillings(row.price?.transfer),
      } : undefined)];
  },
});

export const providers: SearchProvider[] = [supporthost, resellerTz, udReselling, domai, domaiBasic];
