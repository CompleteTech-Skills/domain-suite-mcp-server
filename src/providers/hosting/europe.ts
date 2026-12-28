import { z } from 'zod';
import { normalizeDomain, splitDomain } from '../../domain-utils.js';
import { json } from '../../http.js';
import { defineProvider, result } from '../base.js';
import type { Price } from '../../types.js';
import { currency, named, post, registrar } from './common.js';

// Infomaniak's V2 example payload uses strings for API booleans. Never
// coerce other non-empty strings (including "false") to true.
const bool = z.union([z.boolean(), z.enum(['true', 'false']).transform(v => v === 'true')]);
const ikPricing = z.object({
  currency,
  registration_period_prices: z.array(z.object({
    period: z.number().int().optional(), amount_excl_tax: z.number().nonnegative(),
    amount_base_excl_tax: z.number().nonnegative().optional(),
  })).optional(),
});
const ikCheck = z.object({
  result: z.literal('success'),
  data: named.extend({
    is_available: bool, need_transfer: bool, is_premium: bool,
    action: z.object({ name: z.enum(['registration', 'transfer']), pricing: ikPricing.optional() }).optional(),
  }),
});

export const infomaniak = defineProvider({
  id: 'infomaniak', name: 'Infomaniak', upstream: 'infomaniak', quotes: true, batchSize: 1,
  credentials: ['INFOMANIAK_ACCOUNT_ID', 'INFOMANIAK_TOKEN'],
  async check([domain]) {
    const account = process.env.INFOMANIAK_ACCOUNT_ID!;
    if (!/^[a-zA-Z0-9_-]+$/.test(account)) throw new Error('Invalid account ID');
    const { data } = ikCheck.parse(await json(`https://api.infomaniak.com/2/domains/accounts/${account}/check`,
      post({ domain }, process.env.INFOMANIAK_TOKEN!)));
    if (data.need_transfer || data.action?.name === 'transfer') {
      if (data.is_available) throw new Error('Contradictory registration and transfer response');
      return [result(data.domain, data.need_transfer ? 'registered' : 'unavailable', 'registrar',
        'Transfer required. No new registration price.')];
    }
    const check = registrar(data.domain, data.is_available, data.is_premium);
    const pricing = data.action?.pricing;
    const availablePrices = pricing?.registration_period_prices;
    if (data.is_available && pricing && availablePrices?.length === 1) {
      // "period" is documented as an index, not a duration in years.
      const offered = availablePrices[0];
      check.quote = { currency: pricing.currency, reportedAmount: offered.amount_excl_tax,
        premium: data.is_premium, promotion: offered.amount_base_excl_tax !== undefined &&
          offered.amount_excl_tax < offered.amount_base_excl_tax ? 'Reduced registration price' : undefined,
        note: 'Registration amount excluding tax. Billing duration unverified.' };
    }
    return [check];
  },
});

const ovhOffer = z.object({
  action: z.enum(['create', 'transfer']), pricingMode: z.string(), orderable: z.boolean(),
  duration: z.array(z.string()), phase: z.string().optional(),
  prices: z.array(z.object({
    label: z.string(), price: z.object({ currencyCode: currency, value: z.number() }),
  })),
});

async function ovhOffers(domain: string) {
  const cart = process.env.OVH_CART_ID!;
  if (!/^[a-zA-Z0-9_-]+$/.test(cart)) throw new Error('Invalid cart ID');
  // A pre-existing cart scopes this GET to an OVH subsidiary and currency.
  // Do not create, assign, add items to, or check out the cart.
  const url = `https://api.eu.ovhcloud.com/1.0/order/cart/${cart}/domain?domain=${domain}`;
  const response = await json(url, { headers: { Authorization: `Bearer ${process.env.OVH_PAT}` } });
  return z.array(ovhOffer).parse(response).map(offer => {
    const mode = offer.pricingMode.replace(new RegExp('^' + offer.action + '-'), '');
    const prices = new Map(offer.prices.map(row => [row.label, row.price]));
    const total = prices.get('TOTAL');
    const value = (label: string) => {
      const price = prices.get(label);
      if (price && price.value >= 0 && price.currencyCode === total?.currencyCode) return price.value;
    };
    return { ...offer, mode, value, currency: total?.currencyCode };
  });
}

export const ovh = defineProvider({
  id: 'ovh', name: 'OVHcloud EU', upstream: 'ovh', credentials: ['OVH_CART_ID', 'OVH_PAT'],
  batchSize: 1, quotes: true,
  notes: ['Existing cart required. Aftermarket lookup requires a full domain.'],
  async check([domain]) {
    const offers = await ovhOffers(domain);
    const registrations = offers.filter(p => p.action === 'create' && p.orderable);
    const transferable = offers.some(p => p.action === 'transfer' && p.orderable);
    if (!registrations.length && transferable) {
      return [result(domain, 'unavailable', 'registrar', 'Only transfer or resale offers returned.')];
    }
    if (registrations.length !== 1 || transferable) {
      return [result(domain, 'unknown', 'registrar', 'No unambiguous registration offer.')];
    }
    const offer = registrations[0];
    if (!['default', 'premium'].includes(offer.mode) || offer.phase && offer.phase !== 'ga') {
      return [result(domain, 'restricted', 'registrar', 'Special registration conditions.')];
    }
    const premium = offer.mode === 'premium';
    const check = registrar(domain, true, premium);
    const total = offer.value('TOTAL');
    if (total !== undefined && offer.currency && offer.duration.includes('P1Y')) {
      check.quote = { currency: offer.currency, registrationCost: total, minimumRegistrationYears: 1,
        mandatoryFees: offer.value('FEE'), feesIncluded: true, premium, renewalCost: offer.value('RENEW'),
        promotion: offer.value('DISCOUNT') ? 'Discount included in offer total' : undefined,
        note: 'OVHcloud cart offer. Verify tax and registrant eligibility.' };
    }
    return [check];
  },
  async resale(query) {
    const domain = normalizeDomain(query);
    const offers = await ovhOffers(domain);
    return offers.filter(p => p.action === 'transfer' && p.orderable && /^aftermarket[12]$/.test(p.mode))
      .map(p => ({ domain, kind: 'aftermarket', currency: p.currency, price: p.value('TOTAL'),
        renewalCost: p.value('RENEW') }));
  },
});

const scwUrl = 'https://api.scaleway.com/domain/v2beta1';
const scwHeaders = () => ({ 'X-Auth-Token': process.env.SCW_SECRET_KEY! });
const scwDomain = named.extend({ available: z.boolean() });
const scwTld = z.object({
  name: z.string(), duration_in_years_min: z.number().int().positive(),
  offers: z.record(z.object({
    price: z.object({ currency_code: currency, units: z.number().int().nonnegative(),
      nanos: z.number().int().min(0).max(999_999_999) }),
  })),
});

async function scwSearch(anonymous: boolean, domains: string[], strict: boolean, tlds: string[]) {
  const params = new URLSearchParams({ strict_search: String(strict) });
  for (const domain of domains) params.append(anonymous ? 'domain' : 'domains', domain);
  for (const tld of tlds) params.append('tlds', tld);
  if (!anonymous) params.set('include_exact_match', 'true');
  const path = anonymous ? 'search-domains-console' : 'search-domains';
  const payload = z.object({
    exact_match_domain: scwDomain.nullish(), available_domains: z.array(z.unknown()).nullish(),
  }).parse(await json(`${scwUrl}/${path}?${params}`, anonymous ? {} : { headers: scwHeaders() }));
  const rows = (payload.available_domains ?? []).flatMap(item => {
    const parsed = scwDomain.safeParse(item);
    return parsed.success ? [parsed.data] : [];
  });
  const exact = payload.exact_match_domain;
  if (exact && !rows.some(r => r.domain === exact.domain && r.available === exact.available)) rows.push(exact);
  return rows;
}

function scwMethods(anonymous: boolean) {
  return {
    async check(domains: string[]) {
      const tlds = [...new Set(domains.map(domain => splitDomain(domain).tld))];
      const rows = await scwSearch(anonymous, domains, true, tlds);
      return rows.map(row => registrar(row.domain, row.available));
    },
    async suggest(query: string, tlds: string[]) {
      const label = query.replace(/\s/g, '').toLowerCase();
      if (!/^[a-z0-9-]{1,63}$/.test(label)) return [];
      const rows = await scwSearch(anonymous, [label], false, tlds);
      return rows.filter(row => row.available).map(row => row.domain);
    },
  };
}

export const scaleway = defineProvider({
  id: 'scaleway', name: 'Scaleway', upstream: 'scaleway', credentials: ['SCW_SECRET_KEY'], batchSize: 10,
  ...scwMethods(false),
  async estimate(tld): Promise<Price | null> {
    const response = await json(`${scwUrl}/tlds?tlds=${tld}`, { headers: scwHeaders() });
    const row = z.array(scwTld).parse(response?.tlds).find(t => t.name.replace(/^\./, '') === tld);
    const code = row?.offers.create?.price.currency_code;
    if (!row || !code) return null;
    const amount = (key: string) => {
      const price = row.offers[key]?.price;
      if (price?.currency_code === code) return price.units + price.nanos / 1e9;
    };
    const registrationCost = row.duration_in_years_min === 1 ? amount('create') : undefined;
    return { currency: code, registrationCost, renewalCost: amount('renew'), transferCost: amount('transfer'),
      reportedAmount: amount('create'), minimumRegistrationYears: row.duration_in_years_min,
      note: 'TLD offer. Multi-year term totals are unverified.' };
  },
});

export const scalewayPublic = defineProvider({
  id: 'scaleway-public', name: 'Scaleway public search', upstream: 'scaleway', credentials: [], batchSize: 1,
  notes: ['Same upstream as Scaleway authenticated search.'],
  ...scwMethods(true),
});
