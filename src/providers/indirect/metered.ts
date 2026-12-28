import { z } from 'zod';
import { fresh } from '../../evidence.js';
import { json, ProviderError } from '../../http.js';
import { defineProvider, money, result, type CheckResult, type SearchProvider } from '../base.js';
import { exactQuery, post, rows, seed } from './shared.js';

const whoisxml = defineProvider({
  id: 'whoisxml', name: 'WhoisXML API', upstream: 'whoisxml', credentials: ['WHOISXML_API_KEY'],
  batchSize: 1, metered: true, maxRequests: 3,
  notes: ['One DA credit per check. Domain suggestions use a separate DRS credit per request.'],
  async check([domain]) {
    const params = new URLSearchParams({
      apiKey: process.env.WHOISXML_API_KEY!, domainName: domain, credits: 'DA',
      mode: 'DNS_AND_WHOIS', rdap: '0', outputFormat: 'JSON',
    });
    const data = await json('https://domain-availability.whoisxmlapi.com/api/v1?' + params);
    const info = z.object({
      domainName: z.string(), domainAvailability: z.enum(['AVAILABLE', 'UNAVAILABLE', 'UNDETERMINED']),
    }).parse(data?.DomainInfo);
    return [result(info.domainName, info.domainAvailability === 'UNAVAILABLE' ? 'unavailable' : 'unknown',
      'whois', 'DNS with WHOIS/RDAP fallback reports ' + info.domainAvailability + '. Not a registry check.')];
  },
  async suggest(query, tlds, limit) {
    const data = await post('https://domains-subdomains-discovery.whoisxmlapi.com/api/v2', {
      apiKey: process.env.WHOISXML_API_KEY, domains: { include: [seed(query) + '.*'] },
    });
    return z.array(z.string()).max(10_000).parse(data?.domainsList)
      .filter(name => tlds.some(tld => name.toLowerCase().endsWith('.' + tld))).slice(0, limit);
  },
});

const freaksUrl = 'https://api.whoisfreaks.com/v3.0/domain/availability?';
const whoisfreaks = defineProvider({
  id: 'whoisfreaks', name: 'WhoisFreaks', upstream: 'whoisfreaks', credentials: ['WHOISFREAKS_API_KEY'],
  batchSize: 100, metered: true, maxRequests: 2,
  rateLimits: [{ units: 'requests', limit: 5, windowMs: 60_000 }],
  notes: ['One credit per name. Suggestions request five alternatives (two credits including the seed).'],
  async check(domains) {
    const params = new URLSearchParams({ apiKey: process.env.WHOISFREAKS_API_KEY!, source: 'whois' });
    const data = await post(freaksUrl + params, { domainNames: domains });
    return rows(data?.bulk_domain_availability_response).map(({ domain, status, availability, lifecycle_stage }) => {
      if (status !== true) return result(domain, 'failed', 'whois', 'WHOIS lookup failed.');
      if (availability === 'UNAVAILABLE') {
        if (lifecycle_stage === 'registered') return result(domain, 'registered', 'whois', 'Registered in live WHOIS.');
        if (lifecycle_stage === 'restricted') return result(domain, 'restricted', 'whois', 'Registry restriction in WHOIS.');
        return result(domain, 'unavailable', 'whois', 'WHOIS reports unavailable.');
      }
      if (availability === 'AVAILABLE' || availability === 'UNKNOWN')
        return result(domain, 'unknown', 'whois', 'WHOIS reports ' + availability + '. Confirm at a registrar.');
      return result(domain, 'failed', 'whois', 'Invalid availability result.');
    });
  },
  async suggest(query, tlds) {
    const params = new URLSearchParams({
      apiKey: process.env.WHOISFREAKS_API_KEY!, domain: seed(query) + '.' + tlds[0],
      sug: 'true', count: '5', source: 'whois',
    });
    const data = await json(freaksUrl + params);
    return rows(data?.domain_available_response).filter(row => row.availability === 'AVAILABLE').map(row => row.domain);
  },
});

function fastlyRequest(tool: 'status' | 'suggest', params: Record<string, string>) {
  return json('https://api.fastly.com/domain-management/v1/tools/' + tool + '?' + new URLSearchParams(params),
    { headers: { 'Fastly-Key': process.env.FASTLY_API_TOKEN! } });
}

const fastly = defineProvider({
  id: 'fastly', name: 'Fastly Domain Research', upstream: 'fastly', credentials: ['FASTLY_API_TOKEN'],
  batchSize: 1, metered: true, maxRequests: 3,
  notes: ['Enable Domain Research on the Fastly account. Listing search requires a full domain.'],
  async check([domain]) {
    const row = z.object({ domain: z.string(), status: z.string().min(1), scope: z.string().optional() })
      .parse(await fastlyRequest('status', { domain }));
    // Default scope is Precise. The status is a space-delimited compound. Never
    // promote a partial match, a timeout fallback or an estimate to availability.
    if (row.scope !== undefined && row.scope.toLowerCase() !== 'precise')
      return [result(row.domain, 'unknown', 'indexed', 'Response was not a precise check.')];
    if (row.status === 'inactive' || row.status === 'undelegated inactive')
      return [result(row.domain, 'available', 'registry', 'Fastly Precise reports inactive.')];
    const flags = new Set(row.status.split(/\s+/));
    if (!flags.has('inactive') && !flags.has('unknown')) {
      if (flags.has('reserved')) return [result(row.domain, 'reserved', 'registry', 'Reserved by registry.')];
      if (flags.has('active') || flags.has('parked'))
        return [result(row.domain, 'unavailable', 'registry', 'Active or parked domain.')];
    }
    return [result(row.domain, 'unknown', 'registry', flags.has('premium')
      ? 'Premium status. Confirm availability and pricing at a registrar.' : 'No decisive status.')];
  },
  async suggest(query, tlds) {
    const data = await fastlyRequest('suggest', { query, defaults: tlds.join(',') });
    return rows(data?.results).filter(row => !row.path).map(row => row.domain);
  },
  async resale(query, _tlds, limit) {
    const domain = exactQuery(query);
    if (!domain) return [];
    const data = await fastlyRequest('status', { domain, scope: 'estimate' });
    if (data?.domain !== domain) throw new Error('Unexpected aftermarket result');
    const offers = z.array(z.object({ price: z.string().optional(), currency: z.string().regex(/^[A-Z]{3}$/).optional() }))
      .parse(data.offers ?? []);
    return offers.slice(0, limit).map(offer => ({
      domain, price: money(offer.price), currency: offer.currency, kind: 'listed',
    }));
  },
});

const whoxy = defineProvider({
  id: 'whoxy', name: 'Whoxy', upstream: 'whoxy', credentials: ['WHOXY_API_KEY'],
  batchSize: 1, metered: true, maxRequests: 3,
  notes: ['Live WHOIS credits and keyword search credits are separate.'],
  async check([domain]) {
    const params = new URLSearchParams({ key: process.env.WHOXY_API_KEY!, whois: domain });
    const data = z.object({ status: z.literal(1), domain_name: z.string(), domain_registered: z.enum(['yes', 'no']) })
      .parse(await json('https://api.whoxy.com/?' + params));
    return [result(data.domain_name, data.domain_registered === 'yes' ? 'registered' : 'unknown',
      'whois', data.domain_registered === 'yes' ? 'Registered in live WHOIS.' : 'No WHOIS registration found.')];
  },
  async suggest(query) {
    const params = new URLSearchParams({ key: process.env.WHOXY_API_KEY!, reverse: 'whois', keyword: seed(query) });
    const data = await json('https://api.whoxy.com/?' + params);
    if (data?.status !== 1) throw new Error('Keyword search failed');
    return z.array(z.object({ domain_name: z.string() })).parse(data.search_result).map(row => row.domain_name);
  },
});

// Only parse domain-registration fields. Discard raw records and contact details.
function single(id: string, name: string, credential: string,
  lookup: (domain: string, key: string) => Promise<CheckResult>, upstream = id): SearchProvider {
  return defineProvider({
    id, name, upstream, metered: true, maxRequests: 2, credentials: [credential], batchSize: 1,
    async check([domain]) { return [await lookup(domain, process.env[credential]!)]; },
  });
}

const apiNinjas = single('api-ninjas', 'API Ninjas', 'API_NINJAS_KEY', async (domain, key) => {
  const data = await json('https://api.api-ninjas.com/v1/domain?domain=' + domain, { headers: { 'X-Api-Key': key } });
  if (typeof data?.available !== 'boolean') throw new Error('Invalid availability response');
  if (data.available === false && typeof data.creation_date === 'number' && data.creation_date > 0 && data.registrar)
    return result(data.domain, 'registered', 'whois', 'Registration date and registrar found.');
  return result(data.domain, data.available ? 'unknown' : 'unavailable', 'whois',
    data.available ? 'Reported free. No registry confirmation.' : 'Reported unavailable.');
});

const ip2whois = single('ip2whois', 'IP2WHOIS', 'IP2WHOIS_API_KEY', async (domain, key) => {
  const data = await json('https://api.ip2whois.com/v2?' + new URLSearchParams({ key, domain }));
  if (data?.error || typeof data?.domain !== 'string') throw new Error('Invalid WHOIS response');
  const registered = typeof data.create_date === 'string' && Number.isFinite(Date.parse(data.create_date));
  return result(data.domain, registered ? 'registered' : 'unknown', 'whois',
    registered ? 'WHOIS creation record found.' : 'Registration could not be determined.');
});

const whoisjson = single('whoisjson', 'WhoisJSON', 'WHOISJSON_API_KEY', async (domain, key) => {
  const data = await json('https://whoisjson.com/api/v1/domain-availability?domain=' + domain,
    { headers: { Authorization: 'TOKEN=' + key } });
  if (typeof data?.available !== 'boolean') throw new Error('Invalid cached availability response');
  return result(data.domain, 'unknown', 'indexed', data.available
    ? 'Cached WHOIS/RDAP reports free (up to three hours old).' : 'Cached WHOIS/RDAP reports taken (up to three hours old).');
});
whoisjson.rateLimits = [{ units: 'requests', limit: 20, windowMs: 60_000 }];

const scrappa = single('scrappa', 'Scrappa', 'SCRAPPA_API_KEY', async (domain, key) => {
  const data = await json('https://scrappa.co/api/domains/availability?domain=' + domain,
    { headers: { 'X-API-KEY': key } });
  if (data?.status === 'registered' && data.registered === true && data.available === false &&
      data.source === 'rdap' && data.rdap_status_code === 200)
    return result(data.domain, 'registered', 'rdap', 'Live RDAP registration found.');
  if (data?.status === 'probably_available' || data?.status === 'unknown')
    return result(data.domain, 'unknown', 'rdap', 'RDAP did not confirm registration.');
  throw new Error('Inconsistent RDAP response');
}, 'rdap');

const domaintools = single('domaintools', 'DomainTools', 'DOMAINTOOLS_API_KEY', async (domain, key) => {
  let data;
  try {
    data = await json('https://api.domaintools.com/v1/' + domain + '/rdap/parsed/',
      { headers: { 'X-Api-Key': key } });
  } catch (error) {
    if (!(error instanceof ProviderError) || error.httpStatus !== 404) throw error;
    return result(domain, 'unknown', 'indexed', 'No cached RDAP data available.');
  }
  const entries = z.array(z.object({ source: z.string(), timestamp: z.string().datetime(), record: z.string() }))
    .parse(data?.response?.domain_rdap);
  const row = entries.find(item => item.source === 'registry') ?? entries.find(item => item.source === 'registrar');
  if (!row) throw new Error('No registration record');
  const record = z.object({ objectClassName: z.literal('domain'), ldhName: z.string() }).parse(JSON.parse(row.record));
  const check = fresh(row.timestamp) ? result(record.ldhName, 'registered', 'rdap', 'Recent RDAP registration found.')
    : result(record.ldhName, 'unknown', 'indexed', 'Historical RDAP registration.');
  return { ...check, checkedAt: row.timestamp };
}, 'rdap');

export const metered: SearchProvider[] = [
  whoisxml, whoisfreaks, fastly, whoxy, apiNinjas, ip2whois, whoisjson, scrappa, domaintools,
];
