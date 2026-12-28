import { z } from 'zod';
import { json } from '../../http.js';
import type { Price } from '../../types.js';
import { defineProvider, money, result } from '../base.js';

export const dotly = defineProvider({
  id: 'dotly', name: 'dotly.id', upstream: 'dotly', credentials: ['DOTLY_API_KEY'],
  batchSize: 50, quotes: true, rateLimits: [{ units: 'requests', limit: 20, windowMs: 60_000 }],
  async check(domains) {
    const query = new URLSearchParams({ domains: domains.join(','), periodYears: '1' });
    const reply = await json(`https://api.dotly.id/v1/availability?${query}`, {
      headers: { 'X-Api-Key': process.env.DOTLY_API_KEY! },
    });
    if (reply?.periodYears !== 1) throw new Error('Unexpected dotly.id pricing term');
    return z.array(z.object({
      domain: z.string(), status: z.string(), available: z.boolean(), priceIdr: z.unknown(),
    })).parse(reply.domains).map(row => {
      if (row.status === 'available' && row.available) {
        const amount = money(row.priceIdr);
        return result(row.domain, 'available', 'registry', 'dotly.id one-year availability',
          amount === undefined ? undefined : {
            currency: 'IDR', registrationCost: amount, minimumRegistrationYears: 1, note: 'Includes VAT',
          });
      }
      if (row.status === 'unavailable' && !row.available) return result(row.domain, 'unavailable', 'registry', 'Unavailable');
      return result(row.domain, 'unknown', 'registrar', 'Unresolved dotly.id status');
    });
  },
});

const rateTable = z.record(z.unknown());
const computingRates = z.object({ register: rateTable, renew: rateTable.optional(), transfer: rateTable.optional() });

function priceTerms(currency: unknown, table: z.infer<typeof computingRates>): Price | undefined {
  const years = Object.keys(table.register).filter(key => /^(?:[1-9]|10)$/.test(key)).map(Number);
  if (!years.length) return;
  const term = Math.min(...years);
  const total = money(table.register[term]);
  if (total === undefined) return;
  return {
    currency: typeof currency === 'string' ? currency : 'UNKNOWN', minimumRegistrationYears: term,
    registrationCost: term === 1 ? total : undefined, totalInitialCost: total,
    renewalCost: money(table.renew?.[1]), transferCost: money(table.transfer?.[1]),
  };
}

async function computingGet(path: 'domains/check' | 'prices', params: Record<string, string>) {
  const token = process.env.COMPUTING_ID_API_KEY!;
  if (token.startsWith('dr_test_')) throw new Error('Computing ID test credentials disabled');
  const reply = await json(`https://api.computing.id/domainreseller/v1/${path}?${new URLSearchParams(params)}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (reply?.test_mode || reply?.error) throw new Error('Sandbox or failed Computing ID response');
  return reply;
}

export const computingId = defineProvider({
  id: 'computing-id', name: 'Computing ID', upstream: 'computing-id', credentials: ['COMPUTING_ID_API_KEY'],
  batchSize: 1, quotes: true, rateLimits: [{ units: 'requests', limit: 60, windowMs: 60_000 }],
  async check([domain]) {
    const reply = await computingGet('domains/check', { domain });
    const item = z.object({
      domain: z.string(), available: z.boolean().nullable(), premium: z.boolean(), purchasable: z.boolean(),
      price: computingRates.extend({ currency: z.string() }).nullish(),
    }).parse(reply.data);
    const name = item.domain;
    if (item.available === null) return [result(name, 'failed', 'registrar', 'Registrar unreachable')];
    if (!item.available) return [result(name, 'unavailable', 'registry', 'Domain unavailable')];
    if (item.premium) return [result(name, 'restricted', 'registry', 'Premium names excluded from reseller program')];
    if (!item.purchasable) return [result(name, 'unsupported', 'registrar', 'Not sold by reseller')];
    return [result(name, 'available', 'registry', 'Direct registrar check',
      item.price ? priceTerms(item.price.currency, item.price) : undefined)];
  },
  async estimate(tld) {
    const reply = await computingGet('prices', { tld });
    const price = z.array(computingRates.extend({ tld: z.string() })).parse(reply.data)
      .find(row => row.tld.replace(/^\./, '') === tld);
    return price ? priceTerms(reply.meta?.currency, price) ?? null : null;
  },
});

function dewabizGet(path: 'domains/availability' | 'account/prices', params: Record<string, string>) {
  const auth = Buffer.from(`${process.env.DEWABIZ_RESELLER_ID}:${process.env.DEWABIZ_API_KEY}`).toString('base64');
  return json(`https://api.dewabiz.co.id/v1/${path}?${new URLSearchParams(params)}`, {
    headers: { Authorization: `Basic ${auth}` },
  });
}

export const dewabiz = defineProvider({
  id: 'dewabiz', name: 'DEWABIZ', upstream: 'dewabiz',
  credentials: ['DEWABIZ_RESELLER_ID', 'DEWABIZ_API_KEY'], batchSize: 1, quotes: true,
  async check([domain]) {
    const reply = await dewabizGet('domains/availability', { domain, include_premium_domains: 'true' });
    if (reply?.success !== true) throw new Error('DEWABIZ availability failed');
    // The Swagger schema allows an array, but its own example shows a single object.
    const rows = Array.isArray(reply.data) ? reply.data : [reply.data];
    return z.array(z.object({
      name: z.string(), available: z.number(), is_premium_name: z.boolean(), is_limited_char: z.boolean(),
      premium_registration_price: z.unknown(),
    })).parse(rows).map(row => {
      if (row.available === 0) return result(row.name, 'unavailable', 'registry', 'Not available at DEWABIZ');
      if (row.available !== 1) return result(row.name, 'failed', 'registrar', 'Unexpected availability code');
      const amount = money(row.premium_registration_price);
      return result(row.name, row.is_premium_name ? 'premium' : 'available', 'registry',
        row.is_limited_char ? 'Limited-character rate' : 'DEWABIZ availability',
        amount === undefined || (!row.is_limited_char && !row.is_premium_name) ? undefined : {
          reportedAmount: amount, currency: 'UNKNOWN', premium: row.is_premium_name,
          note: 'DEWABIZ availability omits currency and term',
        });
    });
  },
  async estimate(tld) {
    const reply = await dewabizGet('account/prices', { 'domainExtension[extension]': `.${tld}` });
    const table = z.array(z.object({
      domain_extension: z.object({ extension: z.string() }), currency: z.string(),
      registration: rateTable, renewal: rateTable.optional(), transfer: z.unknown(),
    })).parse(reply?.data).find(row => row.domain_extension.extension === `.${tld}`);
    if (!table) return null;
    return priceTerms(table.currency, {
      register: table.registration, renew: table.renewal, transfer: { '1': table.transfer },
    }) ?? null;
  },
});
