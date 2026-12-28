/** Read-only aftermarket sources. A listing is never evidence of availability for registration. */
import { XMLParser, XMLValidator } from 'fast-xml-parser';
import { normalizeDomain, splitDomain } from '../domain-utils.js';
import { json, readText, reportPartial, request, text } from '../http.js';
import { defineProvider, money, type SearchProvider } from './base.js';
import { feeds } from './resale/feeds.js';
import { aftermarketPl } from './resale/aftermarket-pl.js';
import { dynadot } from './resale/dynadot.js';
import { gname } from './resale/gname.js';
import { elitedomains } from './resale/elitedomains.js';
import { domainToolbelt } from './resale/domaintoolbelt.js';
import { domainWeight, freedDomains } from './resale/csv.js';

function rows(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) throw new Error('Missing listings');
  return value.filter(row => row && typeof row === 'object' && !Array.isArray(row));
}

function domainOf(value: unknown, tlds: string[]): string | undefined {
  if (typeof value !== 'string') return;
  try {
    const name = normalizeDomain(value);
    if (!tlds.length || tlds.includes(splitDomain(name).tld)) return name;
  } catch { /* skip malformed rows */ }
}

function timestamp(value: unknown) {
  if (typeof value === 'string' && /^\d{4}-\d\d-\d\dT/.test(value) && Number.isFinite(Date.parse(value))) {
    return new Date(value).toISOString();
  }
}

const sedoXml = new XMLParser({
  parseTagValue: false, processEntities: false, isArray: (_, path) => path === 'SEDOSEARCH.item',
});

const sedo = defineProvider({
  id: 'sedo', name: 'Sedo DomainSearch', upstream: 'sedo',
  credentials: ['SEDO_PARTNER_ID', 'SEDO_SIGN_KEY'], batchSize: 1,
  async resale(query, tlds, limit) {
    // The documented POST variant keeps the sign key and keyword out of the URL.
    const xml = await text('https://api.sedo.com/api/v1/DomainSearch', {
      method: 'POST',
      body: new URLSearchParams({
        partnerid: process.env.SEDO_PARTNER_ID!, signkey: process.env.SEDO_SIGN_KEY!,
        output_method: 'xml', keyword: query, kwtype: 'C',
        tld: tlds.length === 1 ? tlds[0] : '%', resultsize: String(Math.min(limit, 1000)),
      }),
    });
    if (/<!DOCTYPE/i.test(xml) || XMLValidator.validate(xml) !== true) throw new Error('Invalid Sedo XML');
    const root = sedoXml.parse(xml);
    if (root.SEDOFAULT || root.SEDOSEARCH === undefined) throw new Error('Sedo search failed');
    if (root.SEDOSEARCH === '') return [];
    return rows(root.SEDOSEARCH.item).flatMap(row => {
      const domain = domainOf(row.domain, tlds);
      if (!domain || row.type !== 'D') return [];
      const price = money(row.price);
      const currency = new Map([['0', 'EUR'], ['1', 'USD'], ['2', 'GBP']]).get(String(row.currency));
      // 0.00 means "no price defined"; sites (W) aren't domain-only listings.
      return [{ domain, kind: price ? 'asking price' : 'unpriced', price: price || undefined, currency }];
    }).slice(0, limit);
  },
});

const sedoPartner = defineProvider({
  id: 'sedo-partner', name: 'Sedo Partner Search', upstream: 'sedo', credentials: [], batchSize: 1,
  notes: ['Partner integration only. Keyword is sent in a URL. Prices require DomainSearch.'],
  async resale(query, tlds, limit) {
    const body = await text('https://sedo.com/search/keysearch.php4?' + new URLSearchParams({ key: query }));
    if (body.includes('<')) throw new Error('Unexpected partner response');
    return body.split('#').flatMap(value => {
      const domain = domainOf(value, tlds);
      return domain ? [{ domain, kind: 'for sale' }] : [];
    }).slice(0, limit);
  },
});

const dropcatch = defineProvider({
  id: 'dropcatch', name: 'DropCatch Auctions', upstream: 'dropcatch',
  credentials: ['DROPCATCH_TOKEN'], batchSize: 1,
  notes: ['Supply a bearer token from DropCatch /Authorize. Currency is unspecified by the auction schema.'],
  async resale(query, tlds, limit) {
    const params = new URLSearchParams({ searchTerm: query, showAllActive: 'true', size: String(limit) });
    for (const tld of tlds) params.append('Tlds', tld);
    const res = await request('https://api.dropcatch.com/v2/auctions?' + params,
      { headers: { Authorization: 'Bearer ' + process.env.DROPCATCH_TOKEN! } }, [404]);
    // The v2 API documents 404 for a search with no matches.
    if (res.status === 404) {
      await res.body?.cancel();
      return [];
    }
    const data = JSON.parse(await readText(res));
    // OpenAPI names are PascalCase, while its JSON examples use camelCase.
    return rows(data.Items ?? data.items).flatMap(row => {
      const domain = domainOf(row.Name ?? row.name, tlds);
      if (!domain) return [];
      return [{ domain, kind: 'auction high bid', price: money(row.HighBid ?? row.highBid),
        nextBid: money(row.MinimumNextBid ?? row.minimumNextBid), endsAt: timestamp(row.EndTime ?? row.endTime) }];
    }).slice(0, limit);
  },
});

const namecheap = defineProvider({
  id: 'namecheap-auctions', name: 'Namecheap Market Auctions', upstream: 'namecheap',
  credentials: ['NAMECHEAP_MARKET_TOKEN'], batchSize: 1,
  notes: ['Requires a Market key separate from the registrar API and verified phone. First page only.'],
  async resale(query, tlds, limit) {
    const params = new URLSearchParams({ pageSize: String(limit) });
    const exact = domainOf(query, []);
    if (exact) params.set('name', exact);
    else params.set('keywords', query.trim().split(/\s+/).join(','));
    if (tlds.length) params.set('tld', tlds.join(','));
    const data = await json('https://aftermarketapi.namecheap.com/client/api/sales?' + params, {
      headers: { Authorization: 'Bearer ' + process.env.NAMECHEAP_MARKET_TOKEN! },
    });
    if (data.hasMore === true) reportPartial('Namecheap only searched the first auction page');
    return rows(data.items).flatMap(row => {
      const domain = domainOf(row.name, tlds);
      if (!domain || row.status !== 'active' || row.saleType !== 'auction' || (exact && exact !== domain)) return [];
      return [{ domain, kind: 'auction high bid', price: money(row.price), currency: 'USD',
        nextBid: money(row.minBid), renewalCost: money(row.renewPrice), endsAt: timestamp(row.endDate) }];
    }).slice(0, limit);
  },
});

function fromMicros(value: unknown) {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value / 1_000_000;
}

const godaddy = defineProvider({
  id: 'godaddy-auctions', name: 'GoDaddy Auctions', upstream: 'godaddy',
  credentials: ['GODADDY_KEY', 'GODADDY_SECRET'], batchSize: 1,
  notes: ['Exact listing lookup. Supply a domain, or a single label and tlds. High bids exclude renewal and transfer.'],
  async resale(query, tlds, limit) {
    const candidates = query.includes('.') ? [query] : tlds.map(tld => query + '.' + tld);
    const domains = candidates.flatMap(candidate => domainOf(candidate, tlds) ?? []).slice(0, 50);
    if (!domains.length) return [];
    const data = await json('https://api.godaddy.com/v1/customers/MY/aftermarket/listings/available?includes=listing', {
      method: 'POST',
      headers: {
        Authorization: 'sso-key ' + process.env.GODADDY_KEY! + ':' + process.env.GODADDY_SECRET!,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ domains }),
    });
    const found = new Map<string, Record<string, unknown> | null>();
    for (const row of rows(data.availabilities)) {
      const domain = domainOf(row.domainName, tlds);
      if (domain && domains.includes(domain)) found.set(domain, found.has(domain) ? null : row);
    }
    return domains.flatMap(domain => {
      const row = found.get(domain);
      if (row?.status === 'UNAVAILABLE') return [];
      if (!row || row.status !== 'AVAILABLE') {
        reportPartial('Missing, invalid or duplicate GoDaddy listing result');
        return [];
      }
      const item = row.listing as Record<string, unknown> | undefined;
      if (item?.kind !== 'FULL' && item?.kind !== 'MIN') {
        reportPartial('GoDaddy listing details missing');
        return [];
      }
      const currency = typeof item.currencyId === 'string' && /^[A-Z]{3}$/.test(item.currencyId) ? item.currencyId : undefined;
      const buyNow = item.listingType !== 'EXPIRY_AUCTIONS' && fromMicros(item.priceBuyItNow);
      const kind = item.listingType === 'EXPIRY_AUCTIONS' ? 'auction high bid' : buyNow ? 'buy now' : 'aftermarket listing';
      return [{ domain, kind,
        currency, price: buyNow || fromMicros(item.priceCurrent), nextBid: fromMicros(item.priceNextBid),
        renewalCost: fromMicros(item.priceRenewal), transferCost: fromMicros(item.priceTransfer),
        endsAt: timestamp(item.auctionEndAt) }];
    }).slice(0, limit);
  },
});

export const providers: SearchProvider[] = [sedo, sedoPartner, dropcatch, namecheap, godaddy, dynadot, aftermarketPl, gname, elitedomains, domainToolbelt, freedDomains, domainWeight, ...feeds];
