import { splitDomain } from '../../domain-utils.js';
import { json, reportPartial } from '../../http.js';
import type { Listing } from '../../types.js';
import { defineProvider, money, result, type CheckResult } from '../base.js';
import { callMcp } from '../mcp/client.js';
import { bearer, date, list, object, quota, rows } from './rows.js';

// Only carry a platform identifier across the provider boundary. A source's
// raw annotations, buyer tracking data and arbitrary URLs are never copied.
const platform = (value: unknown) =>
  typeof value === 'string' && /^[a-z0-9.-]{1,50}$/i.test(value) ? value.toLowerCase() : undefined;

const upsnatch = defineProvider({
  id: 'upsnatch', name: 'UpSnatch', upstream: 'upsnatch', credentials: ['UPSNATCH_API_KEY'],
  batchSize: 1, metered: true, concurrency: 1, rateLimits: [quota(30), quota(200, 3_600_000)],
  notes: ['Explorer or higher. Search consumes the returned row count. Personal research only.'],
  async resale(query, tlds, limit) {
    const data = await json('https://api.upsnatch.com/v1/search/classic?page_size=' + Math.min(50, limit), {
      method: 'POST', headers: bearer(process.env.UPSNATCH_API_KEY!),
      body: JSON.stringify({ keyword: query, tlds: tlds.length ? tlds : undefined, excludeAdult: true }),
    });
    return rows(data.results, (row, domain): Listing[] => {
      if (row.available === false || typeof row.type !== 'string' ||
          !['AUCTION', 'DROPPED', 'MARKETPLACE', 'PENDING_DELETE'].includes(row.type)) return [];
      const url = 'https://app.upsnatch.com/go/' + domain;
      return [{
        domain, kind: row.type.toLowerCase(), upstream: platform(row.provider),
        price: money(row.price), currency: row.currency === 'USD' ? 'USD' : undefined,
        endsAt: date(row.auctionEndTime), url: row.purchaseUrl === url ? url : undefined,
      }];
    }).flat();
  },
});

const catchdoms = defineProvider({
  id: 'catchdoms', upstream: 'catchdoms', name: 'CatchDoms free MCP', credentials: [], batchSize: 1,
  rateLimits: [{ units: 'domains', limit: 3, windowMs: 60_000 }], notes: ['Only ten visible names. No hidden rows are decoded.'],
  async resale(query, tlds, limit) {
    return callMcp({ id: 'catchdoms', url: 'https://catchdoms.com/mcp/catchdoms/free', tool: 'search_domains' },
      { contains: query, ...tlds.length ? { tld: tlds.map(t => '.' + t).join(',') } : {}, limit: Math.min(10, limit) },
      data => catchListings(list(data)));
  },
});

function catchListings(data: unknown) {
  return rows(data, (row, domain) => ({
    domain, upstream: platform(row.source), kind: row.type === 'auction' ? 'auction' : 'marketplace',
    // REST and MCP docs describe different price filters. Never infer a
    // currency for the mixed-source feed from either one.
    price: money(row.effective_price ?? row.max_bid ?? row.price), endsAt: date(row.auction_end_date),
  }), 'name');
}

const catchPro = defineProvider({
  id: 'catchdoms-pro', upstream: 'catchdoms', name: 'CatchDoms licensed API',
  credentials: ['CATCHDOMS_API_KEY'], optional: ['CATCHDOMS_PLAN'], batchSize: 1, metered: true,
  rateLimits: [quota(15)], notes: ['Internal use. Authority+ required for redistribution and pending deletes.'],
  async resale(query, tlds, limit) {
    const plan = process.env.CATCHDOMS_PLAN;
    const params = new URLSearchParams({ contains: query, per_page: String(Math.min(limit, 100)) });
    if (tlds.length === 1) params.set('tld', '.' + tlds[0]);
    const headers = bearer(process.env.CATCHDOMS_API_KEY!);
    const response = await json('https://catchdoms.com/api/domains?' + params, { headers });
    const result: Listing[] = catchListings(response.data);
    if (plan === 'authority-plus' && result.length < limit) {
      try {
        const pending = await callMcp({
          id: 'catchdoms-pro', url: 'https://catchdoms.com/mcp/catchdoms',
          tool: 'search_pending_delete_domains', tokenEnv: 'CATCHDOMS_API_KEY',
        }, { contains: query, ...tlds.length ? { tld: tlds.join(',') } : {}, limit: limit - result.length },
        data => rows(list(data), (_, domain) => ({ domain, kind: 'pending_delete' })));
        result.push(...pending);
      } catch {
        reportPartial('Pending delete catalog unavailable');
      }
    }
    return result;
  },
  async suggest(query, tlds, limit) {
    if (!['authority', 'authority-plus'].includes(process.env.CATCHDOMS_PLAN ?? '')) {
      throw new Error('Authority required for the deleted inventory');
    }
    const params = new URLSearchParams({ contains: query, source: 'regfree', per_page: String(Math.min(limit, 100)) });
    if (tlds.length === 1) params.set('tld', '.' + tlds[0]);
    const response = await json('https://catchdoms.com/api/domains?' + params, {
      headers: bearer(process.env.CATCHDOMS_API_KEY!),
    });
    return rows(response.data, (_, domain) => domain, 'name');
  },
});

const karma = defineProvider({
  id: 'karma-domains', upstream: 'karma-domains', name: 'Karma.Domains', credentials: ['KARMA_DOMAINS_API_KEY'],
  batchSize: 1, metered: true, rateLimits: [quota(60)], maxRequests: 3,
  notes: ['Pro plan. WHOIS/DNS screening uses credits and cannot confirm registration availability.'],
  async check([domain]) {
    const data = await json('https://api.karma.domains/v1/domains/checker/expiry?domain=' + encodeURIComponent(domain),
      { headers: bearer(process.env.KARMA_DOMAINS_API_KEY!) });
    if (typeof data.available !== 'boolean' || typeof data.domain !== 'string') throw new Error('Invalid expiry result');
    return [result(data.domain, data.available ? 'unknown' : 'unavailable', 'whois',
      data.available ? 'Karma WHOIS/DNS suggests a possible opening.' : 'Karma WHOIS/DNS indicates registration or reservation.')];
  },
  async resale(query, tlds, limit) {
    if (query.length > 350) throw new Error('Karma filter is too long');
    const data = await json('https://api.karma.domains/v1/reports/search?page_size=' + Math.min(limit, 100), {
      method: 'POST', headers: bearer(process.env.KARMA_DOMAINS_API_KEY!),
      body: JSON.stringify({ domain: query, tlds: tlds.length ? tlds.join(',') : undefined }),
    });
    return rows(data.report_list, (row, domain) => ({
      domain, asOf: date(row.updated_at), kind: platform(row.report_type),
    }));
  },
});

const kitsBase = 'https://premium-api.domainkits.com/api/v1';
async function kitSearch(category: 'market' | 'deleted' | 'expired', query: string, tlds: string[], limit: number) {
  const keyword = query.replace(/\s+/g, '');
  if (!/^[a-z0-9-]{2,64}$/i.test(keyword)) throw new Error('DomainKits requires a label keyword');
  const params = new URLSearchParams({ query: keyword, limit: String(Math.min(limit, 100)) });
  if (tlds.length && tlds.length <= 10) params.set('tld', tlds.join(','));
  const data = await json(kitsBase + '/search/' + category + '?' + params, {
    headers: { 'X-API-Key': process.env.DOMAINKITS_API_KEY! },
  });
  if (data.success !== true) throw new Error('DomainKits search failed');
  return rows(data.data, (row, domain) => ({
    domain, kind: category, upstream: platform(row.platform), asOf: date(row.found_date),
  }));
}

const domainkits = defineProvider({
  id: 'domainkits', upstream: 'domainkits', name: 'DomainKits', credentials: ['DOMAINKITS_API_KEY'],
  batchSize: 500, metered: true, concurrency: 1, rateLimits: [quota(10), quota(50, 86_400_000)],
  notes: ['Premium or above. Indexed results only. Each bulk check spends four search credits.'],
  async check(domains) {
    const labels = domains.map(splitDomain);
    const prefixes = [...new Set(labels.map(n => n.sld).filter(s => s.length > 1))];
    const tlds = [...new Set(labels.map(n => n.tld))];
    const records: CheckResult[] = domains.filter((_, i) => labels[i].sld.length < 2)
      .map(name => result(name, 'unsupported', 'indexed', 'DomainKits requires two or more characters.'));
    if (!prefixes.length) return records;
    const data = await json(kitsBase + '/bulk/tld-check', {
      method: 'POST', headers: { 'X-API-Key': process.env.DOMAINKITS_API_KEY!, 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'check', prefixes, tlds }),
    });
    if (data.success !== true || !Array.isArray(data.data)) throw new Error('Invalid DomainKits batch');
    const requested = new Set(domains);
    for (const entry of data.data) {
      if (!object(entry) || typeof entry.prefix !== 'string' || !object(entry.tlds)) continue;
      for (const [tld, status] of Object.entries(entry.tlds)) {
        const name = (entry.prefix + '.' + tld).toLowerCase().replace(/\.$/, '');
        if (!requested.has(name)) continue; // response is a cross-product
        if (status === 'available') {
          records.push(result(name, 'unknown', 'indexed', 'No registration in the DomainKits index.'));
        } else if (status === 'registered' || status === 'expiring' || status === 'for_sale') {
          records.push(result(name, 'unavailable', 'indexed', 'DomainKits indexed status ' + status));
        } else records.push(result(name, 'failed', 'indexed', 'Unrecognized DomainKits status.'));
      }
    }
    return records;
  },
  async resale(query, tlds, limit) {
    const found = await kitSearch('market', query, tlds, limit);
    if (found.length < limit) {
      try { found.push(...await kitSearch('expired', query, tlds, limit - found.length)); }
      catch { reportPartial('DomainKits expired inventory unavailable'); }
    }
    return found;
  },
  async suggest(query, tlds, limit) {
    return (await kitSearch('deleted', query, tlds, limit)).map(item => item.domain);
  },
});

function matches(query: string, domain: string) {
  const term = query.trim().toLowerCase();
  return domain === term || term.split(/\s+/).every(word => domain.includes(word));
}

const continental = defineProvider({
  id: 'continental', upstream: 'continental.net', name: 'continental.net', credentials: [], batchSize: 1,
  notes: ['Link to https://www.continental.net/ if republishing. Strongest 100 entries per feed.'],
  async resale(query, _, limit) {
    const found: Listing[] = [];
    for (const name of ['auctions', 'closeouts', 'backorder-auctions', 'today', 'tomorrow']) {
      try {
        const data = await json('https://www.continental.net/drop-feed/?list=' + name + '&n=100');
        found.push(...rows(data.domains, (row, domain) => ({
          domain, kind: name, asOf: date(data.updated), endsAt: date(row.ends),
          price: money(typeof row.price === 'string' ? row.price.replace(/^\$/, '') : row.price),
        })).filter(item => matches(query, item.domain)));
      } catch {
        reportPartial('Continental feed unavailable');
        break;
      }
      if (found.length >= limit) break;
    }
    return found;
  },
  async suggest(query) {
    const data = await json('https://www.continental.net/drop-feed/?list=available&n=100');
    return rows(data.domains, (row, domain) => row.caught === true ? [] : [domain])
      .flat().filter(domain => matches(query, domain));
  },
});

const dropped = defineProvider({
  id: 'dropped-domains', upstream: 'droppeddomains.net', name: 'droppeddomains.net',
  credentials: [], optional: ['DROPPED_DOMAINS_KEY'], batchSize: 1, rateLimits: [quota(200, 86_400_000)],
  notes: ['Daily feed. First 10 names anonymously or up to 25 with a free key. Local keyword match only.'],
  async suggest(query, tlds) {
    const key = process.env.DROPPED_DOMAINS_KEY;
    const params = new URLSearchParams({ limit: '25' });
    if (tlds.length === 1) params.set('tld', tlds[0]);
    const data = key ? await json('https://droppeddomains.net/api/v1/drops?' + params, { headers: bearer(key) })
      : await json('https://droppeddomains.net/api/today.json');
    return rows(list(data), (_, domain) => domain).filter(domain => matches(query, domain));
  },
});

const hunterBase = 'https://hunter.domains/api/v1';
async function hunterListings(query: string, tlds: string[], limit: number, available: boolean) {
  if (query.length > 60) throw new Error('Hunter query length exceeds 60 characters');
  const params = new URLSearchParams({ q: query, per_page: String(Math.min(100, limit)) });
  if (tlds.length) params.set('tld', tlds.join(','));
  const response = await json(hunterBase + (available ? '/domains/available?' : '/domains?') + params, {
    headers: bearer(process.env.HUNTER_DOMAINS_API_KEY!),
  });
  return rows(response.data, (row, domain): Listing[] => {
    if (available) return row.status === 'available' ? [{ domain }] : [];
    const offer = row.listing;
    if (row.status === 'ended' || !object(offer)) return [];
    return [{
      domain, kind: platform(offer.type), price: money(offer.price_usd), currency: 'USD',
      upstream: platform(offer.source), endsAt: date(offer.ends_at), asOf: date(row.found_at),
    }];
  }).flat();
}

const hunter = defineProvider({
  id: 'hunter-domains', upstream: 'hunter.domains', name: 'Hunter.domains',
  credentials: ['HUNTER_DOMAINS_API_KEY'], batchSize: 20,
  rateLimits: [quota(30), quota(1000, 86_400_000), { units: 'domains', limit: 200, windowMs: 3_600_000 }],
  notes: [
    'Verify service ownership and TLS before configuring. Direct documentation TLS failed during research.',
    'Free key limits apply. The dropped list may require Pro. RDAP absence is inconclusive.',
  ],
  async check(domains) {
    const params = new URLSearchParams({ domains: domains.join(',') });
    const response = await json(hunterBase + '/tools/availability?' + params, {
      headers: bearer(process.env.HUNTER_DOMAINS_API_KEY!),
    });
    return rows(response.data, (row, domain) => {
      const status = row.state === 'registered' ? 'registered' : row.state === 'dropping' ? 'unavailable' :
        row.state === 'available' || row.state === 'unknown' ? 'unknown' : 'failed';
      return { ...result(domain, status, 'rdap',
        row.state === 'available' ? 'Hunter RDAP found no record.' : 'Hunter RDAP screening.'), upstream: 'rdap' };
    });
  },
  async suggest(query, tlds, limit) {
    return (await hunterListings(query, tlds, limit, true)).map(item => item.domain);
  },
  async resale(query, tlds, limit) {
    return hunterListings(query, tlds, limit, false);
  },
});

export const expiry = [upsnatch, catchdoms, catchPro, karma, domainkits, continental, dropped, hunter];
