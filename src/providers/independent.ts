import { z } from 'zod';
import { normalizeDomain } from '../domain-utils.js';
import { exactQuery, rows, seed } from './indirect/shared.js';
import { json } from '../http.js';
import { defineProvider, result, type SearchProvider } from './base.js';

const row = z.object({
  domainName: z.string(),
  registrar: z.object({
    available: z.boolean().nullish(), status: z.string(), isPremium: z.boolean().optional(),
  }),
});

const kmer = defineProvider({
  id: 'kmerhosting', name: 'KmerHosting', upstream: 'kmerhosting',
  credentials: [], batchSize: 20, cacheMs: 15_000,
  rateLimits: [{ units: 'requests', limit: 20, windowMs: 60_000 }],
  notes: ['Public registrar search. Registry freshness and checkout amounts are unspecified.'],
  async check(domains) {
    const reply = await json('https://api.kmerhosting.com/api/domain-search', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ domains }),
    });
    if (reply?.registrarEnvironment !== 'production' || !Array.isArray(reply.results)) {
      throw new Error('Invalid availability envelope');
    }
    return (reply.results as unknown[]).flatMap(item => {
      const parsed = row.safeParse(item);
      if (!parsed.success) return [];
      const { domainName, registrar } = parsed.data;
      const { status, available, isPremium } = registrar;
      if (status === 'unsupported') return [result(domainName, 'unsupported', 'registrar', 'Unsupported extension')];
      if (status === 'unavailable' && available === false) {
        return [result(domainName, 'unavailable', 'registrar', 'Unavailable at KmerHosting')];
      }
      if (status === 'available' && available === true) {
        return [result(domainName, isPremium ? 'premium' : 'available', 'registrar',
          'Registrar reports availability. Independent registry confirmation required.')];
      }
      return [result(domainName, 'unknown', 'registrar', 'No consistent availability indication')];
    });
  },
});

const availability = 'https://api.apifreaks.com/v1.0/domain/availability';
const headers = () => ({ 'X-apiKey': process.env.APIFREAKS_API_KEY!, 'Content-Type': 'application/json' });
const source = () => process.env.APIFREAKS_SOURCE === 'whois' ? 'whois' : 'dns';

const apifreaks = defineProvider({
  id: 'apifreaks', name: 'APIFreaks', upstream: 'apifreaks',
  credentials: ['APIFREAKS_API_KEY'], optional: ['APIFREAKS_SOURCE'],
  batchSize: 50, concurrency: 1, metered: true, suggestCost: true,
  notes: ['Credit charges per name. DNS by default. APIFREAKS_SOURCE=whois uses higher-priced WHOIS.'],
  async check(domains) {
    const method = source();
    if (domains.length === 1) {
      const params = new URLSearchParams({ domain: domains[0], source: method });
      const data = await json(availability + '?' + params, { headers: headers() });
      if (typeof data?.domain !== 'string' || typeof data.domainAvailability !== 'boolean') return [];
      return [result(data.domain, data.domainAvailability ? 'unknown' : 'unavailable', method,
        data.domainAvailability ? 'No match. Check with a registrar.' : 'Service reports unavailable.')];
    }
    // The current bulk reference gives a v2.0 URL and a string availability
    // enum. The older v1.0 overview has booleans. Never interchange the two.
    const data = await json('https://api.apifreaks.com/v2.0/domain/availability?source=' + method, {
      method: 'POST', headers: headers(), body: JSON.stringify({ domainNames: domains }),
    });
    return rows(data?.bulk_domain_availability_response).map(item => {
      const { domain, status, availability, lifecycle_stage: stage } = item;
      if (status !== true || (availability !== 'AVAILABLE' && availability !== 'UNAVAILABLE')) {
        return result(domain, 'failed', method, 'Failed processing or invalid availability value');
      }
      if (availability === 'AVAILABLE') return result(domain, 'unknown', method, 'No match. Check with a registrar.');
      const state = stage === 'restricted' || stage === 'registered' ? stage : 'unavailable';
      return result(domain, state, method, 'Service reports unavailable.');
    });
  },
  async suggest(query, tlds, limit) {
    const domain = exactQuery(query) ?? normalizeDomain(seed(query) + '.' + tlds[0]);
    const params = new URLSearchParams({ domain, source: source(), sug: 'true', count: String(limit) });
    const data = await json(availability + '/suggestions?' + params, { headers: headers() });
    return rows(data?.domain_available_response).filter(r => r.domainAvailability === true).map(r => r.domain);
  },
});

export const providers: SearchProvider[] = [kmer, apifreaks];
