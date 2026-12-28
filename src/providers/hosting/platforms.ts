import { z } from 'zod';
import { normalizeDomain, splitDomain } from '../../domain-utils.js';
import { json, ProviderError } from '../../http.js';
import { defineProvider, money, result, type CheckResult } from '../base.js';
import { currency, named, post, registrar } from './common.js';

const hostingerUrl = 'https://developers.hostinger.com/api';
const hostingerRow = named.extend({
  is_available: z.boolean(), is_alternative: z.boolean().optional(), is_premium: z.boolean().optional(),
  restriction: z.string().nullish(),
});
const hostingerItem = z.object({
  name: z.string(), category: z.literal('DOMAIN'),
  prices: z.array(z.object({
    currency, period: z.number(), period_unit: z.string(),
    first_period_price: z.number().int().nonnegative(), price: z.number().int().nonnegative().optional(),
  })),
});

export const hostinger = defineProvider({
  id: 'hostinger', name: 'Hostinger', upstream: 'hostinger',
  credentials: ['HOSTINGER_API_TOKEN'], batchSize: 10,
  notes: ['One request per distinct base label. Suggestions may use AI.'],
  // Python persists a batch as one request even when SLDs differ. Count
  // names so a mixed batch still stays within the 90 requests/min limit.
  rateLimits: [{ units: 'domains', limit: 90, windowMs: 60_000 }],
  async check(domains) {
    const grouped = new Map<string, string[]>();
    for (const domain of domains) {
      const { sld, tld } = splitDomain(domain);
      grouped.set(sld, [...(grouped.get(sld) ?? []), tld]);
    }
    const rows: CheckResult[] = [];
    for (const [domain, tlds] of grouped) {
      let response;
      try {
        response = z.array(z.unknown()).parse(await json(`${hostingerUrl}/domains/v1/availability`,
          post({ domain, tlds, with_alternatives: false }, process.env.HOSTINGER_API_TOKEN!)));
      } catch (error) {
        // A throttle must reach Python so it can checkpoint the retry window.
        if (!rows.length || error instanceof ProviderError &&
            (error.retryable || error.httpStatus !== undefined)) throw error;
        break;
      }
      for (const entry of response) {
        const parsed = hostingerRow.safeParse(entry);
        if (!parsed.success || parsed.data.is_alternative) continue;
        const row = parsed.data;
        let name: string;
        try { name = normalizeDomain(row.domain); } catch { continue; }
        if (!tlds.some(tld => name === `${domain}.${tld}`)) continue;
        rows.push(row.restriction ? result(row.domain, 'restricted', 'registrar', 'TLD restrictions apply.')
          : registrar(row.domain, row.is_available, row.is_premium));
      }
    }
    return rows;
  },
  async suggest(query, _tlds, limit) {
    const oneWord = /^[a-z0-9-]{1,63}$/i.test(query);
    const route = oneWord ? 'from-domain' : 'from-description';
    const body = oneWord ? { domain: query, limit } : { description: query, limit };
    return z.array(z.string()).parse(await json(`${hostingerUrl}/domains/v1/availability/alternatives-${route}`,
      post(body, process.env.HOSTINGER_API_TOKEN!)));
  },
  async estimate(tld) {
    const query = new URLSearchParams({ category: 'DOMAIN', name: `.${tld.toUpperCase()}*` });
    const rows = z.array(z.unknown()).parse(await json(`${hostingerUrl}/billing/v1/catalog?${query}`, {
      headers: { Authorization: `Bearer ${process.env.HOSTINGER_API_TOKEN}` },
    }));
    const offers = rows.flatMap(row => {
      const item = hostingerItem.safeParse(row);
      if (!item.success || item.data.name.split(/\s/)[0].toLowerCase() !== '.' + tld) return [];
      return item.data.prices.filter(p => (p.period === 1 && p.period_unit === 'year') ||
        (p.period === 12 && p.period_unit === 'month'));
    });
    if (offers.length !== 1) return null;
    const price = offers[0];
    return { currency: price.currency, registrationCost: price.first_period_price / 100,
      renewalCost: price.price === undefined ? undefined : price.price / 100, minimumRegistrationYears: 1,
      promotion: price.price !== undefined && price.first_period_price < price.price ? 'First period discount' : undefined,
      note: 'Standard catalog price excluding VAT. Premium names can cost more.' };
  },
});

async function squarespaceGet(path: string, args: Record<string, string>) {
  return json('https://api.squarespace.com/reseller/v1/' + path + '?' + new URLSearchParams(args),
    { headers: { Authorization: `Bearer ${process.env.SQUARESPACE_RESELLER_TOKEN}` } });
}

export const squarespace = defineProvider({
  id: 'squarespace', name: 'Squarespace Reseller', upstream: 'squarespace',
  credentials: ['SQUARESPACE_RESELLER_TOKEN'], batchSize: 1, explicitOnly: true, independentCatalog: true,
  notes: ['Check shortlisted names only. Reseller availability excludes premium names.'],
  async check([domain]) {
    const response = z.object({
      domainName: z.string(), availability: z.enum(['AVAILABLE', 'UNAVAILABLE', 'UNSUPPORTED', 'UNKNOWN', 'ERROR']),
      claimKey: z.string().nullish(),
    }).parse(await squarespaceGet('domains/availability', { domainName: domain }));
    const statuses = { AVAILABLE: 'available', UNAVAILABLE: 'unavailable', UNSUPPORTED: 'unsupported',
      UNKNOWN: 'unknown', ERROR: 'failed' } as const;
    return [result(response.domainName, response.claimKey ? 'restricted' : statuses[response.availability],
      'registrar', response.claimKey ? 'Trademark claim acknowledgment required.' :
        'Reseller availability. Premium names cannot be acquired through this API.')];
  },
  async suggest(query, tlds) {
    // The search API accepts Unicode keywords, availability expects A-labels.
    const searchQuery = query.replace(/[^\p{L}\p{M}\p{N}\s-]/gu, ' ').trim();
    if (!searchQuery || searchQuery.length > 63 || /^-|-$|^..--/.test(searchQuery)) return [];
    return z.object({ suggestions: z.array(z.string()).nullable() }).parse(
      await squarespaceGet('domains/suggestions', { searchQuery, tlds: tlds.join(',') })).suggestions ?? [];
  },
  async estimate(tld) {
    const response = await squarespaceGet('pricing', { productType: 'DOMAIN', productName: '.' + tld });
    const plans = z.object({ pricing: z.array(z.object({
      productName: z.string(), productType: z.string(), currency, price: z.number().nonnegative(), frequency: z.string(),
    })).nullable() }).parse(response).pricing?.filter(p => p.productType === 'DOMAIN' &&
      p.productName.toLowerCase() === '.' + tld && p.frequency === 'ANNUALLY');
    if (plans?.length !== 1) return null;
    return { currency: plans[0].currency, registrationCost: plans[0].price, minimumRegistrationYears: 1,
      note: 'Annual wholesale reseller rate.' };
  },
});

async function whmcsRequest(action: 'DomainWhois' | 'GetTLDPricing', domain?: string) {
  const endpoint = new URL(process.env.WHMCS_API_URL!);
  if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.search ||
      endpoint.hash || !endpoint.pathname.endsWith('/includes/api.php')) throw new Error('Invalid WHMCS endpoint');
  const body = new URLSearchParams({ action, identifier: process.env.WHMCS_IDENTIFIER!,
    secret: process.env.WHMCS_SECRET!, responsetype: 'json' });
  if (domain) body.set('domain', domain);
  const response = await json(endpoint, { method: 'POST', body });
  if (response?.result !== 'success') throw new Error('WHMCS request failed');
  return response;
}

export const whmcs = defineProvider({
  id: 'whmcs', name: 'WHMCS', upstream: 'Operator-configured WHMCS WHOIS and catalog',
  credentials: ['WHMCS_API_URL', 'WHMCS_IDENTIFIER', 'WHMCS_SECRET'],
  batchSize: 1, explicitOnly: true, bulk: false,
  notes: ['Only use with an authorized installation and WHOIS sources that permit this lookup.'],
  async check([domain]) {
    const { status } = z.object({ status: z.enum(['available', 'unavailable']) })
      .parse(await whmcsRequest('DomainWhois', domain));
    return [result(domain, status === 'available' ? 'unknown' : 'unavailable', 'whois',
      status === 'available' ? 'No WHOIS match. Registration remains unconfirmed.' : 'WHMCS WHOIS reports unavailable.')];
  },
  async estimate(tld) {
    const data = await whmcsRequest('GetTLDPricing');
    const rates = data.pricing?.[tld];
    const registrationCost = money(rates?.register?.['1']);
    if (registrationCost === undefined || rates?.tld !== tld) return null;
    return { currency: currency.parse(data.currency?.code), registrationCost, minimumRegistrationYears: 1,
      renewalCost: money(rates.renew?.['1']), transferCost: money(rates.transfer?.['1']) };
  },
});

async function wixGet(operation: string, args: URLSearchParams) {
  return json('https://www.wixapis.com/domain-search/v2/' + operation + '?' + args, {
    headers: { Authorization: process.env.WIX_API_KEY!, 'wix-account-id': process.env.WIX_ACCOUNT_ID! },
  });
}

export const wix = defineProvider({
  id: 'wix', name: 'Wix', upstream: 'wix', credentials: ['WIX_API_KEY', 'WIX_ACCOUNT_ID'], batchSize: 1,
  async check([domain]) {
    if (domain.length > 63) return [result(domain, 'unsupported', 'registrar', 'Wix limits domains to 63 characters.')];
    const row = named.extend({ available: z.boolean(), premium: z.boolean().optional() }).parse(
      (await wixGet('check-domain-availability', new URLSearchParams({ domain })))?.availability);
    return [registrar(row.domain, row.available, row.premium)];
  },
  async suggest(query, tlds, limit) {
    if (query.length > 100 || /[^a-z0-9. -]/i.test(query)) return [];
    const params = new URLSearchParams({ query, 'paging.limit': String(Math.min(limit, 50)) });
    for (const tld of tlds.slice(0, 10)) params.append('tlds', tld);
    const response = z.object({ suggestions: z.array(named) }).parse(await wixGet('suggest-domains', params));
    return response.suggestions.map(item => item.domain);
  },
});

const wpStates = new Map<string, CheckResult['status']>([
  ['available', 'available'], ['available_premium', 'premium'], ['available_reserved', 'reserved'],
  ['registered_domain', 'registered'], ['registered_on_other_site_same_user', 'registered'],
  ['registered_on_same_site', 'registered'], ['not_available', 'unavailable'],
  ['restricted_domain', 'restricted'], ['forbidden_domain', 'restricted'],
  ['available_but_not_registrable', 'restricted'], ['tld_not_supported', 'unsupported'],
  ['invalid_tld', 'unsupported'], ['tld_not_supported_temporarily', 'unsupported'],
  ['domain_availability_throttle', 'failed'], ['availability_check_error', 'failed'],
]);

async function wpGet(path: string) {
  return json('https://public-api.wordpress.com/rest/' + path,
    { headers: { Authorization: `Bearer ${process.env.WPCOM_TOKEN}` } });
}

export const wordpress = defineProvider({
  id: 'wordpress', name: 'WordPress.com', upstream: 'wordpress', credentials: ['WPCOM_TOKEN'],
  batchSize: 1, estimates: true,
  async check([domain]) {
    const data = z.object({
      domain_name: z.string(), status: z.string(), currency_code: currency.optional(),
      sale_cost: z.number().nonnegative().optional(), is_price_limit_exceeded: z.boolean().optional(),
      is_supported_premium_domain: z.boolean().optional(),
    }).parse(await wpGet(`v1.3/domains/${domain}/is-available`));
    const state = data.is_price_limit_exceeded || data.is_supported_premium_domain === false &&
      data.status === 'available_premium' ? 'restricted' : wpStates.get(data.status) ?? 'unknown';
    // Localized display strings (including "Free") are not numerical amounts.
    const quote = data.sale_cost !== undefined && data.currency_code && ['available', 'premium'].includes(state)
      ? { currency: data.currency_code, reportedAmount: data.sale_cost, promotion: 'Sale price',
        note: 'Displayed sale amount. Billing term unspecified.', exact: false } : undefined;
    return [result(data.domain_name, state, 'registrar', 'WordPress.com availability status.', quote)];
  },
  async suggest(query, _tlds, limit) {
    const params = new URLSearchParams({ query, quantity: String(limit),
      include_wordpressdotcom: 'false', include_dotblogsubdomain: 'false', only_wordpressdotcom: 'false' });
    return z.array(z.object({ domain_name: z.string() })).parse(
      await wpGet('v1.1/domains/suggestions?' + params)).map(item => item.domain_name);
  },
});

const storeAmount = z.object({ code: currency, value: z.string() });
const storeTerm = z.object({
  period: z.number().int().positive(), register: storeAmount.nullish(),
  renew: storeAmount.nullish(), transfer: storeAmount.nullish(),
});
async function cpanelRead(func: 'domain_availability' | 'domain_suggestions', params: Record<string, string>) {
  const host = process.env.CPANEL_HOST!;
  const user = process.env.CPANEL_USERNAME!;
  if (!/^[a-z0-9.-]+$/i.test(host) || !/^[a-z0-9_-]+$/i.test(user)) throw new Error('Invalid cPanel configuration');
  const url = `https://${host}:2083/execute/DomainRecommendations/${func}?${new URLSearchParams(params)}`;
  const payload = await json(url, { headers: { Authorization: `cpanel ${user}:${process.env.CPANEL_API_TOKEN}` } });
  return z.object({ func: z.literal(func), module: z.literal('DomainRecommendations'),
    result: z.object({ status: z.literal(1), data: z.unknown() }),
  }).parse(payload).result.data;
}

export const cpanel = defineProvider({
  id: 'cpanel', name: 'cPanel UAPI', upstream: 'Configured cPanel domain store (may be WHMCS)',
  credentials: ['CPANEL_HOST', 'CPANEL_USERNAME', 'CPANEL_API_TOKEN'], batchSize: 1, quotes: true,
  notes: ['Requires Domain Recommendations. Store may cache suggestions for two minutes.'],
  async check([domain]) {
    const data = z.object({
      domain_name: z.string(), is_domain_available: z.boolean(), is_tld_available: z.boolean(),
      is_premium: z.boolean(), pricing: z.array(z.unknown()).nullish(), shortest_period: z.unknown().optional(),
    }).parse(await cpanelRead('domain_availability', { domain, use_cache: '0' }));
    if (!data.is_tld_available) {
      return [result(data.domain_name, 'unsupported', 'registrar', 'Unsupported TLD at this store.')];
    }
    const row = registrar(data.domain_name, data.is_domain_available, data.is_premium);
    // Premium pricing has a separate, store-specific structure. Never
    // substitute the store's ordinary TLD rate for a premium quote.
    if (!data.is_domain_available || data.is_premium) return [row];
    const terms = (data.pricing?.length ? data.pricing : [data.shortest_period]).flatMap(value => {
      const term = storeTerm.safeParse(value);
      return term.success && money(term.data.register?.value) !== undefined ? [term.data] : [];
    });
    const first = terms.sort((a, b) => a.period - b.period)[0];
    if (first?.register && terms.filter(term => term.period === first.period).length === 1) {
      const { code, value } = first.register;
      row.quote = { currency: code, premium: false, minimumRegistrationYears: first.period,
        totalInitialCost: money(value), registrationCost: first.period === 1 ? money(value) : undefined,
        renewalCost: first.period === 1 && first.renew?.code === code ? money(first.renew.value) : undefined,
        transferCost: first.period === 1 && first.transfer?.code === code ? money(first.transfer.value) : undefined,
      };
    }
    return [row];
  },
  async suggest(query, _tlds, limit) {
    const data = await cpanelRead('domain_suggestions', { search_field: query, page: '1', page_size: String(limit) });
    return Object.keys(z.object({ suggestions: z.record(z.object({ pricing: z.array(z.unknown()) })) })
      .parse(data).suggestions);
  },
});
