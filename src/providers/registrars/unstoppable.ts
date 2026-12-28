import { splitDomain } from '../../domain-utils.js';
import { json } from '../../http.js';
import type { AvailabilityStatus, Listing, Price } from '../../types.js';
import { defineProvider, result, type SearchProvider } from '../base.js';
import { bearer, canonical, cents, currency, object, post, rows, years, type Row } from './common.js';

const api = 'https://api.unstoppabledomains.com';
const userAuth = () => bearer(process.env.UNSTOPPABLE_API_KEY!);
const resellerAuth = () => bearer(process.env.UNSTOPPABLE_RESELLER_KEY!);

async function action(method: 'ud_domains_search' | 'ud_tld_list' | 'ud_expireds_list', body: Row) {
  return json(api + '/mcp/v1/actions/' + method, post(body, userAuth()));
}

async function supportedTlds(): Promise<Set<string>> {
  const { tlds } = await action('ud_tld_list', {});
  if (!Array.isArray(tlds) || tlds.some(tld => typeof tld !== 'string')) throw new Error('Missing UD TLDs');
  return new Set(tlds);
}

async function userSearch(query: string, tlds: string[], limit: number) {
  const supported = await supportedTlds();
  const extensions = tlds.filter(tld => supported.has(tld));
  const results: Row[] = [];
  // Up to five extensions per query. Empty filter requests the provider's default set.
  for (let i = 0; i < Math.max(extensions.length, tlds.length ? 0 : 1) && results.length < limit; i += 5) {
    const data = await action('ud_domains_search', {
      query, tlds: extensions.length ? extensions.slice(i, i + 5) : undefined, limit: Math.min(100, limit),
    });
    results.push(...rows(data.results));
  }
  return results;
}

const listed = new Set(['registered-listed-for-offers', 'registered-listed-for-sale']);
const user = defineProvider({
  id: 'unstoppable', name: 'Unstoppable Domains User API', upstream: 'unstoppable',
  credentials: ['UNSTOPPABLE_API_KEY'], batchSize: 10, quotes: true,
  async check(domains) {
    const supported = await supportedTlds();
    const query = domains.filter(domain => supported.has(splitDomain(domain).tld));
    const checks = domains.filter(domain => !query.includes(domain)).map(domain =>
      result(domain, 'unsupported', 'registrar', 'Outside the Unstoppable TLD list.'));
    if (!query.length) return checks;
    const data = await action('ud_domains_search', { query, limit: 100 });
    for (const row of rows(data.results)) {
      const domain = canonical(row.name);
      if (!query.includes(domain)) continue;
      const market = object(row.marketplace);
      const status = market.status;
      // available=true also covers resale listings. Always inspect marketplace.status.
      if (row.available === true && status === 'available' && market.source === 'unstoppable_domains') {
        const price = object(row.pricing);
        const total = cents(price.amount);
        const list = cents(price.listAmount);
        checks.push(result(domain, 'available', 'registrar', 'Fresh registration offer. Registry freshness unspecified.',
          total === undefined ? undefined : {
            currency: currency(price.currency), totalInitialCost: total,
            promotion: list !== undefined && list > total ? 'Discounted from ' + list : undefined,
            note: 'Registration amount. No term in the User API response.',
          }));
      } else {
        const state = listed.has(String(status)) || status === 'registered-not-for-sale' ? 'registered' :
          status === 'invalid' ? 'unsupported' : status === 'unavailable' ? 'unavailable' : 'failed';
        checks.push(result(domain, state, 'registrar', 'No fresh registration offered.'));
      }
    }
    return checks;
  },
  async suggest(query, tlds, limit) {
    return (await userSearch(query, tlds, limit)).filter(row =>
      row.available === true && object(row.marketplace).status === 'available')
      .map(row => canonical(row.name)).slice(0, limit);
  },
  async resale(query, tlds, limit) {
    const [sales, drops] = await Promise.allSettled([
      userSearch(query, tlds, limit),
      action('ud_expireds_list', { query, tlds: tlds.length ? tlds : undefined, limit }).then(d => rows(d.domains)),
    ]);
    if (sales.status === 'rejected' && drops.status === 'rejected') throw sales.reason;
    const inventory: Listing[] = [];
    if (sales.status === 'fulfilled') for (const row of sales.value) {
      const market = object(row.marketplace);
      if (!listed.has(String(market.status))) continue;
      const fixed = market.status === 'registered-listed-for-sale';
      const price = object(row.pricing);
      inventory.push({ domain: canonical(row.name), kind: fixed ? 'buy now' : 'offers',
        upstream: market.source === 'afternic' || market.source === 'sedo' ? market.source : 'unstoppable',
        price: fixed ? cents(price.amount) : undefined, currency: fixed ? currency(price.currency) : undefined });
    }
    if (drops.status === 'fulfilled') for (const row of drops.value) {
      if (row.status === 'COMING_SOON' || row.status === 'AVAILABLE_BACKORDER') {
        inventory.push({ domain: canonical(row.name), kind: row.status === 'COMING_SOON' ? 'pending delete' : 'backorder' });
      }
    }
    return inventory.slice(0, limit);
  },
});

async function partner(path: string, params = new URLSearchParams()) {
  return json(api + '/partner/v3/' + path + (params.size ? '?' + params : ''), { headers: resellerAuth() });
}

function subtotal(price: unknown) {
  const item = object(price);
  // API timestamps are Unix time. Reject malformed or expired offers.
  const expiry = item.validUntilTimestamp;
  if (expiry !== undefined && (typeof expiry !== 'number' ||
    (expiry < 1e12 ? expiry * 1000 : expiry) <= Date.now())) return;
  if (item.type === 'DEFERRED') return;
  return cents(object(item.subTotal).usdCents);
}

function partnerPrice(info: Row): Price | undefined {
  const item = object(info.registration);
  const total = subtotal(item);
  if (total === undefined) return;
  const constraints = object(info.constraints);
  const length = years(object(object(constraints.registration).period).min);
  return {
    currency: 'USD', premium: item.type === 'PREMIUM', totalInitialCost: total,
    minimumRegistrationYears: length, registrationCost: length === 1 ? total : undefined,
    renewalCost: length === 1 ? subtotal(info.renewal) : undefined, transferCost: subtotal(info.transfer),
    promotion: Array.isArray(item.adjustments) && item.adjustments.length ? 'Includes price adjustments' : undefined,
    note: 'Unstoppable reseller subtotal.',
  };
}

const states = new Map<string, AvailabilityStatus>([
  ['REGISTERED', 'registered'], ['RESERVED', 'reserved'], ['PROTECTED', 'restricted'],
  ['DISALLOWED', 'restricted'], ['REGISTRATION_PENDING', 'unavailable'], ['AVAILABLE_FROM_SELLER', 'unavailable'],
  ['AVAILABLE_BACKORDER', 'unavailable'], ['COMING_SOON', 'unavailable'], ['EXCEEDS_PRICE_LIMIT', 'restricted'],
  ['UNKNOWN_MAINTENANCE', 'unknown'], ['AVAILABLE_FROM_ISSUER', 'unknown'],
]);

const reseller = defineProvider({
  id: 'unstoppable-reseller', name: 'Unstoppable Domains Reseller API', upstream: 'unstoppable',
  credentials: ['UNSTOPPABLE_RESELLER_KEY'], batchSize: 50, quotes: true,
  async check(domains) {
    const params = new URLSearchParams({ '$expand': 'registration' });
    for (const domain of domains) params.append('query', domain);
    const entries = rows((await partner('domains', params)).items);
    return Promise.all(entries.map(async row => {
      const domain = canonical(row.name);
      const item = object(row.availability);
      if (item.source !== 'UD' || item.status !== 'AVAILABLE') {
        return result(domain, states.get(String(item.status)) ?? 'failed', 'registrar',
          'No direct Unstoppable registration offered.');
      }
      const details = entries.length === 1 && domains.length === 1 && domains[0] === domain ?
        await partner('pricing/dns/domains/' + domain).catch(() => null) : null;
      const quote = partnerPrice({ registration: item.price, constraints: item.constraints,
        ...object(item.additionalPricing), ...object(details) });
      return result(domain, quote?.premium ? 'premium' : 'available', 'registrar',
        'Reseller registration offer. Registry freshness unspecified.', quote);
    }));
  },
  async estimate(tld) {
    const data = await partner('pricing/dns/tlds/' + tld);
    return data?.name === tld ? partnerPrice(data) ?? null : null;
  },
  async suggest(query, tlds, limit) {
    if (!tlds.length) return [];
    const params = new URLSearchParams({ query });
    for (const tld of tlds) params.append('ending', tld);
    return rows((await partner('suggestions/domains', params)).items)
      .map(row => canonical(row.name)).slice(0, limit);
  },
  async resale(query, tlds, limit) {
    if (!tlds.length) throw new Error('TLD filter required');
    const params = new URLSearchParams({ q: query, perPage: String(Math.min(limit, 100)), '$page': '1' });
    for (const tld of tlds) params.append('tlds', tld);
    const listings = rows((await partner('marketplace/domains/listings', params)).items);
    return listings.filter(row => row.status === 'ACTIVE' && (row.expiresAt === undefined ||
      (typeof row.expiresAt === 'number' && row.expiresAt * 1000 > Date.now()))).map(row => ({
        domain: canonical(row.domain), currency: 'USD', kind: 'asking price', price: cents(object(row.listPrice).usdCents),
      }));
  },
});

export const unstoppable: SearchProvider[] = [user, reseller];
