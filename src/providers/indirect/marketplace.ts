import { z } from 'zod';
import { json } from '../../http.js';
import { fresh } from '../../evidence.js';
import { defineProvider, result, type CheckResult } from '../base.js';
import { rows, seed } from './shared.js';

const helenisHost = 'domain-availability-whois-lookup-rdap.p.rapidapi.com';
const helenisBase = 'https://' + helenisHost + '/v1/domain/';
const impaktHost = 'domain-email-toolkit-api.p.rapidapi.com';
const impaktBase = 'https://' + impaktHost + '/domains/availability?';

function helenisHeaders() {
  return { 'X-RapidAPI-Host': helenisHost, 'X-RapidAPI-Key': process.env.HELENIS_RAPIDAPI_KEY! };
}

function impaktHeaders() {
  return { 'X-RapidAPI-Host': impaktHost, 'X-RapidAPI-Key': process.env.IMPAKT_RAPIDAPI_KEY! };
}

function parseChecks(payload: unknown, methodField: 'source' | 'method'): CheckResult[] {
  return rows(payload).map(row => {
    const source = row[methodField];
    const method = source === 'rdap' || source === 'whois' || source === 'dns' ? source : 'indexed';
    if (row.status === 'unknown' || row.status === 'likely_available' ||
        (row.status === 'available' && row.available === true))
      return result(row.domain, 'unknown', method, 'No conclusive registration evidence.');
    if (row.status !== 'registered' || row.available !== false)
      return result(row.domain, 'failed', method, 'Inconsistent registration evidence.');
    if (method === 'dns' || method === 'indexed')
      return result(row.domain, 'unknown', method, 'Indirect taken signal.');
    const hit = result(row.domain, 'registered', method, 'Registration record found.');
    if (methodField === 'source') return hit;
    const stamp = z.string().datetime({ offset: true }).safeParse(row.checkedAt);
    return stamp.success && fresh(stamp.data) ? { ...hit, checkedAt: stamp.data }
      : result(row.domain, 'unknown', 'indexed', 'Registration result is stale or undated.');
  });
}

export const helenis = defineProvider({
  id: 'rapidapi-helenis', name: 'Helenis Domain Availability', upstream: 'helenis',
  credentials: ['HELENIS_RAPIDAPI_KEY'], metered: true, batchSize: 50, maxRequests: 2,
  notes: ['One credit per answered name or extension. Suggestions check up to five extensions.'],
  async check(domains) {
    const data = await json(helenisBase + 'availability/bulk', {
      method: 'POST', headers: { ...helenisHeaders(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ domains }),
    });
    return parseChecks(data?.results, 'source');
  },
  async suggest(query, tlds, limit) {
    const name = seed(query);
    const params = new URLSearchParams({ name, tlds: tlds.slice(0, Math.min(limit, 5)).join(',') });
    const data = await json(helenisBase + 'check?' + params, { headers: helenisHeaders() });
    if (data?.name !== name) throw new Error('Unexpected name');
    return rows(data.results).filter(row => row.status === 'available' && row.available === true).map(row => row.domain);
  },
});

export const impakt = defineProvider({
  id: 'impakt', name: 'Impakt Plughub public demo', upstream: 'impakt',
  credentials: [], batchSize: 1, explicitOnly: true, bulk: false,
  rateLimits: [{ units: 'requests', limit: 5, windowMs: 86_400_000 }],
  notes: ['One explicit domain only. The separate RapidAPI subscription supports bulk queries.'],
  async check([domain]) {
    const data = await json('https://api.impakt.dev/domains/availability?domains=' + domain);
    return parseChecks(data?.results, 'method');
  },
});

export const impaktMarket = defineProvider({
  id: 'impakt-rapidapi', name: 'Impakt Domain and Email Toolkit', upstream: 'impakt',
  credentials: ['IMPAKT_RAPIDAPI_KEY'], metered: true, batchSize: 12, maxRequests: 3,
  async check(domains) {
    const params = new URLSearchParams({ domains: domains.join(','), details: 'false' });
    const data = await json(impaktBase + params, { headers: impaktHeaders() });
    return parseChecks(data?.results, 'method');
  },
  async suggest(query, tlds, limit) {
    const params = new URLSearchParams({
      names: seed(query), tlds: tlds.slice(0, Math.min(10, limit)).join(','), details: 'false',
    });
    const data = await json(impaktBase + params, { headers: impaktHeaders() });
    return rows(data?.results).filter(row => row.status === 'available' || row.status === 'likely_available')
      .map(row => row.domain);
  },
});
