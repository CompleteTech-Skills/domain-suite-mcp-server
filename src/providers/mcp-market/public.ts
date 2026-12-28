import { normalizeDomain } from '../../domain-utils.js';
import { json, readText, reportPartial, request } from '../../http.js';
import { defineProvider, money } from '../base.js';
import { list, quota, rows } from './rows.js';

const huge = defineProvider({
  id: 'hugedomains', upstream: 'hugedomains', name: 'HugeDomains', credentials: [], batchSize: 1,
  async resale(query, tlds, limit) {
    const catalog = 'https://api.hugedomains.com/public/v1/domains';
    const listing = (data: unknown) => rows(data, (row, domain) => ({
      domain, kind: 'buy-now', price: money(row.price),
      currency: row.currency === undefined ? 'USD' :
        typeof row.currency === 'string' && /^[A-Z]{3}$/.test(row.currency) ? row.currency : undefined,
      url: 'https://www.hugedomains.com/domain_profile.cfm?d=' + domain,
    }), 'domainName');
    if (/^[^\s.]+\.[^\s]+$/.test(query)) {
      const domain = normalizeDomain(query);
      const response = await request(catalog + '/' + encodeURIComponent(domain), {}, [404]);
      if (response.status === 404) return [];
      const offers = listing([JSON.parse(await readText(response))]);
      if (offers[0]?.domain !== domain) throw new Error('Listing response mismatch');
      return offers;
    }
    const params = new URLSearchParams({ q: query });
    for (const tld of tlds) params.append('tld', tld);
    const listings = [];
    // HugeDomains fixes page size at ten and caps each search at ten pages.
    const seen = new Set<string>();
    for (let page = 0; page < Math.min(10, Math.ceil(limit / 10)); page++) {
      let payload;
      try {
        payload = await json(catalog + '?' + params);
        listings.push(...listing(payload.domains));
      } catch (error) {
        if (!listings.length) throw error;
        reportPartial('Additional HugeDomains page unavailable');
        break;
      }
      const cursor = payload.next;
      if (typeof cursor !== 'string' || !cursor || cursor.length > 4096 || seen.has(cursor)) break;
      seen.add(cursor);
      params.set('next', cursor);
    }
    return listings.slice(0, limit);
  },
});

const fixed = defineProvider({
  id: '199-domains', upstream: '199-domains', name: '199.domains', credentials: [], batchSize: 1,
  async resale(query, tlds, limit) {
    const params = new URLSearchParams({ q: query, limit: String(Math.min(25, limit)) });
    if (tlds.length === 1) params.set('extension', tlds[0]);
    const data = await json('https://199.domains/api/v1/domains?' + params);
    return rows(data.results, (row, domain) => ({
      domain, kind: 'buy-now', price: money(row.price_usd), currency: 'USD',
    }), 'name');
  },
});

const fun = defineProvider({
  id: 'domains-fun', upstream: 'domains-fun', name: 'domains.fun', credentials: [], batchSize: 1,
  rateLimits: [quota(60)],
  async resale(query, tlds, limit) {
    if (query.length > 80) throw new Error('Search must be at most 80 characters');
    const params = new URLSearchParams({ limit: String(limit) });
    if (query.length >= 2 && /^[a-z0-9]+(?:[ -][a-z0-9]+)*$/i.test(query)) {
      params.set('topic', query);
      if (tlds.length === 1) params.set('q', '.' + tlds[0]);
    } else params.set('q', query);
    const data = await json('https://domains.fun/api/v1/listings?' + params);
    return rows(data.items, (row, domain) => ({
      domain, kind: 'asking', price: money(row.askingUSD), currency: 'USD',
    }), 'name');
  },
});

const globnic = defineProvider({
  id: 'globnic', upstream: 'globnic', name: 'GlobNIC', credentials: [], batchSize: 1,
  async resale(query, _, limit) {
    if (!/^[a-z0-9 .-]{1,100}$/i.test(query)) throw new Error('Unsupported catalog query');
    const params = new URLSearchParams({ query: query.toLowerCase(), limit: String(Math.min(limit, 10)) });
    const data = await json('https://globnic.com/api/agent-commerce/catalog?' + params);
    return rows(list(data), (row, domain) => {
      const cents = money(row.buy_now_price_cents);
      const price = cents !== undefined && Number.isSafeInteger(cents) && cents > 0 ? cents / 100 : undefined;
      return { domain, price, currency: 'USD', kind: price ? 'buy-now' : 'inquiry' };
    });
  },
});

const fourAi = defineProvider({
  id: '4ai', upstream: '4ai', name: '4ai', credentials: [], batchSize: 1,
  async resale(query, tlds, limit) {
    if (tlds.length && !tlds.includes('ai')) return [];
    const params = new URLSearchParams({ q: query, limit: String(Math.min(50, limit)) });
    const data = await json('https://4ai.ai/api/suggest?' + params);
    // Offer-only portfolio. A domain valuation or minimum offer is not a price.
    return rows(list(data), (_, domain) => ({ domain, kind: 'make-offer' }))
      .filter(row => row.domain.endsWith('.ai'));
  },
});

export const publicMarkets = [huge, fixed, fun, globnic, fourAi];
