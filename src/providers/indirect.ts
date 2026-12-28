import { helenis, impakt, impaktMarket } from './indirect/marketplace.js';
import { interweb } from './indirect/interweb.js';
import { fresh } from '../evidence.js';
import { metered } from './indirect/metered.js';
import { json } from '../http.js';
import { defineProvider, money, result, type SearchProvider } from './base.js';
import { bearer, exactQuery, post, rows, seed } from './indirect/shared.js';

// Indexed, RDAP and WHOIS negatives cannot confirm availability. Explicit registry
// reservations, registrations, and failed lookups remain distinct from each other.
const bulksearch = defineProvider({
  id: 'bulksearch', name: 'bulksearch.domains', upstream: 'bulksearch', batchSize: 1000,
  credentials: [], optional: ['BULKSEARCH_API_KEY'], suggestCost: true,
  rateLimits: [
    { units: 'requests', limit: 30, windowMs: 60_000 },
    { units: 'domains', limit: 10_000, windowMs: 86_400_000 },
  ],
  notes: ['Commercial use requires a paid plan. Indexed results, never a live registry check.'],
  async check(domains) {
    const data = await post('https://api.bulksearch.domains/v1/check', { domains }, process.env.BULKSEARCH_API_KEY);
    return rows(data?.results).map(({ domain, status, detail }) => {
      if (status === 'available' || status === 'registered')
        return result(domain, 'unknown', 'indexed', 'Index reports ' + status + '. Confirm with a registrar.');
      if (status === 'unknown') {
        if (detail === 'not_open_for_registration') return result(domain, 'restricted', 'indexed', 'Extension closed.');
        if (detail === 'reserved') return result(domain, 'reserved', 'indexed', 'Index reports a reservation.');
        return result(domain, 'unsupported', 'indexed', 'No data for this extension.');
      }
      return result(domain, 'failed', 'indexed', 'Invalid index result.');
    });
  },
  async suggest(query, tlds, limit) {
    const name = seed(query);
    const data = await post('https://api.bulksearch.domains/v1/names',
      { names: [name], tlds: tlds.slice(0, limit) }, process.env.BULKSEARCH_API_KEY);
    if (!Array.isArray(data?.results) || data.results.length !== 1 || data.results[0]?.name !== name ||
        !Array.isArray(data.results[0].available)) throw new Error('Invalid index response');
    return tlds.filter(tld => data.results[0].available.includes(tld)).map(tld => name + '.' + tld);
  },
});

// Keep the optional daily subscription separate from the free, anonymous index.
const dropping = defineProvider({
  id: 'bulksearch-dropping', name: 'bulksearch.domains Expiring & Dropping',
  upstream: 'bulksearch', credentials: ['BULKSEARCH_API_KEY'], batchSize: 1, metered: true,
  notes: ['Newest feed, first 1,000 rows only. Expiry or a hold does not guarantee release.'],
  async resale(query, tlds, limit) {
    const params = new URLSearchParams();
    if (tlds.length) params.set('tlds', tlds.join(','));
    params.set('limit', '1000');
    const data = await json('https://api.bulksearch.domains/v1/data/dropping?' + params,
      { headers: bearer(process.env.BULKSEARCH_API_KEY) });
    if (data?.feed !== 'dropping' || typeof data.date !== 'string' || !/^\d{4}-\d\d-\d\d$/.test(data.date))
      throw new Error('Invalid feed');
    const term = exactQuery(query) ?? seed(query);
    return rows(data.rows).filter(row => row.domain.toLowerCase().includes(term)).slice(0, limit)
      .map(row => ({ domain: row.domain, kind: 'expiring', asOf: data.date }));
  },
});

const lemon = defineProvider({
  id: 'lemon-domains', name: 'Lemon Domains', upstream: 'lemon-domains', credentials: [],
  optional: ['LEMON_DOMAINS_TOKEN'], batchSize: 25, suggestCost: true,
  rateLimits: [{ units: 'domains', limit: 10_000, windowMs: 86_400_000 }],
  notes: ['Cached shared RDAP/WHOIS results. Full domains only. Free mode places names in the URL.'],
  async check(domains) {
    const token = process.env.LEMON_DOMAINS_TOKEN;
    const data = token
      ? await post('https://lemon.domains/api/v1/availability', { domains }, token)
      : await json('https://lemon.domains/api/tools/availability?names=' + encodeURIComponent(domains.join(',')));
    return rows(data?.rows).map(({ domain, status }) => {
      if (status === 'taken' || status === 'dropping' || status === 'available' || status === 'unknown')
        return result(domain, 'unknown', 'indexed', 'Shared RDAP/WHOIS answer reports ' + status + '.');
      return result(domain, 'failed', 'indexed', 'Invalid cached answer.');
    });
  },
  async suggest(query, tlds, limit) {
    const token = process.env.LEMON_DOMAINS_TOKEN;
    const name = seed(query);
    const extensions = tlds.slice(0, Math.min(limit, token ? 10 : 25));
    const data = token
      ? await post('https://lemon.domains/api/v1/availability',
        { words: [name], tlds: extensions, plural: limit >= 5, hacks: limit >= 5 }, token)
      : await json('https://lemon.domains/api/tools/availability?' +
        new URLSearchParams({ names: name, tlds: extensions.join(',') }));
    return rows(data?.rows).filter(row => row.status === 'available').map(row => row.domain);
  },
});

const dotsweep = defineProvider({
  id: 'dotsweep', name: 'dotsweep', upstream: 'dotsweep', credentials: [], batchSize: 10, estimates: true,
  rateLimits: [{ units: 'requests', limit: 120, windowMs: 60_000 }],
  notes: ['RDAP, WHOIS, cache or DNS. Standard prices only. Listing search requires a full domain.'],
  async check(domains) {
    const data = await post('https://dotsweep.com/check', { domains });
    return rows(data?.results).map(({ domain, status, source, confidence, price, policy }) => {
      const evidence = source === 'rdap' || source === 'dns' || source === 'whois' ? source : 'indexed';
      if (status !== 'unknown' && status !== 'available' && status !== 'taken')
        return result(domain, 'failed', evidence, 'Invalid check response.');
      if (policy && typeof policy === 'object' && 'closed' in policy && policy.closed === true)
        return result(domain, 'restricted', evidence, 'Closed extension.');
      const registered = confidence === 'certain' && status === 'taken' && (evidence === 'rdap' || evidence === 'whois');
      const p = price as Record<string, unknown> | undefined;
      const amount = money(p?.registration);
      return result(domain, registered ? 'registered' : 'unknown', evidence,
        'dotsweep reports ' + status + (confidence === 'certain' ? '.' : ' (estimate).'),
        p?.currency === 'USD' && amount !== undefined ? {
          exact: false, currency: 'USD', registrationCost: amount, renewalCost: money(p.renewal),
          seller: typeof p.source === 'string' && /^[a-z0-9 .-]{1,48}$/i.test(p.source) ? p.source : undefined,
          totalInitialCost: money(p.first_payment), minimumRegistrationYears: money(p.min_term_years),
          promotion: p.promo_first_year === true ? 'First-year promotion' : undefined,
          note: 'Standard extension estimate. Premium and reserved names may differ.',
        } : undefined);
    });
  },
  async resale(query) {
    const domain = exactQuery(query);
    if (!domain) return [];
    const data = await json('https://dotsweep.com/whois/' + domain);
    if (data?.domain !== domain) throw new Error('Unexpected WHOIS result');
    const kind = data.offer?.kind;
    return kind === 'listed' || kind === 'expiring' ? [{ domain, kind }] : [];
  },
});

const enczone = defineProvider({
  id: 'enczone', name: 'EncZone', upstream: 'enczone', credentials: [], batchSize: 1,
  estimates: true, maxRequests: 2, minIntervalMs: 1000,
  notes: ['Public fair use. Prices are indicative.'],
  async check([domain]) {
    const data = await json('https://www.enczone.com/api_whois.php?domain=' + domain);
    if (data?.ok !== true || typeof data.available !== 'boolean') throw new Error('Invalid WHOIS response');
    const registrationCost = money(data.register_price);
    return [result(data.domain, data.available ? 'unknown' : 'unavailable', 'whois',
      data.available ? 'Reported free by WHOIS. Confirm with a registrar.' : 'Reported unavailable.',
      registrationCost !== undefined ? { currency: 'USD', exact: false, registrationCost,
        renewalCost: money(data.renew_price) } : undefined)];
  },
});

const botoi = defineProvider({
  id: 'botoi', name: 'Botoi', upstream: 'rdap', credentials: [], batchSize: 1,
  optional: ['BOTOI_API_KEY'], maxRequests: 5,
  rateLimits: [
    { units: 'requests', limit: 5, windowMs: 60_000 },
    { units: 'requests', limit: 100, windowMs: 86_400_000 },
  ],
  notes: ['Anonymous use for development and demos. Supply a key for production.'],
  async check([domain]) {
    const payload = await post('https://api.botoi.com/v1/domain/availability', { domain }, process.env.BOTOI_API_KEY);
    const data = payload?.data;
    if (payload?.success !== true || typeof data?.available !== 'boolean' || typeof data.registered !== 'boolean' ||
        data.available === data.registered) throw new Error('Invalid RDAP response');
    return [result(data.domain, data.registered ? 'registered' : 'unknown', 'rdap',
      data.registered ? 'Registration found by RDAP.' : 'No RDAP record. Confirm with a registrar.')];
  },
});

const searchwire = defineProvider({
  id: 'searchwire', name: 'Searchwire', upstream: 'rdap', batchSize: 50, credentials: [],
  rateLimits: [{ units: 'requests', limit: 20, windowMs: 86_400_000 }],
  notes: ['Free daily allowance per IP. Uses authoritative RDAP with WHOIS fallback.'],
  async check(domains) {
    const data = await post('https://searchwire.dev/v1/domains/check?fresh=1', { domains });
    return rows(data?.items).map(row => {
      const source = row.source === 'whois' || row.source === 'rdap' ? row.source : 'indexed';
      const verified = row.origin === 'registry' && row.cached === false && source !== 'indexed';
      if (row.registered === true && verified) return result(row.domain, 'registered', source, 'Registry record found.');
      return result(row.domain, 'unknown', verified ? source : 'indexed', 'No fresh registration confirmed.');
    });
  },
});

const monwhois = defineProvider({
  id: 'monwhois', name: 'MonWhois', upstream: 'monwhois', batchSize: 1, credentials: ['MONWHOIS_API_KEY'],
  maxRequests: 2, rateLimits: [
    { units: 'requests', limit: 60, windowMs: 60_000 },
    { units: 'requests', limit: 100, windowMs: 86_400_000 },
  ],
  notes: ['Only domain status from the record is retained. Stale reports are inconclusive.'],
  async check([domain]) {
    const data = await json('https://monwhois.fr/api/v1/domaine/' + domain + '?actualiser=1',
      { headers: bearer(process.env.MONWHOIS_API_KEY) });
    if (data?.type !== 'domain' || typeof data.cible !== 'string' || typeof data.donnees?.status !== 'string')
      throw new Error('Invalid domain report');
    const registered = data.donnees.status === 'registered' && data.perime === false && data.depuis_le_cache === false &&
      typeof data.collecte_le === 'string' && fresh(data.collecte_le);
    return [registered ? { ...result(data.cible, 'registered', 'whois', 'Recent registration found.'),
      checkedAt: new Date(data.collecte_le).toISOString() }
      : result(data.cible, 'unknown', 'indexed', 'No fresh registration confirmed.')];
  },
});

export const providers: SearchProvider[] = [
  bulksearch, lemon, dotsweep, enczone, dropping, botoi, interweb, searchwire, monwhois, helenis, impakt, impaktMarket, ...metered,
];
