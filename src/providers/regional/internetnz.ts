// InternetNZ's registry API uses a separate single-name endpoint for .kiwi.
// Source contracts and access requirements are in docs/providers/regional.json.
import { normalizeDomain, splitDomain } from '../../domain-utils.js';
import { json } from '../../http.js';
import { defineProvider, result, type CheckResult } from '../base.js';

const api = 'https://api.irs.net.nz/api';
const inNZ = (tld: string) => tld === 'nz' || tld.endsWith('.nz');

function decode(entry: unknown): CheckResult[] {
  if (!entry || typeof entry !== 'object' || !('domainName' in entry) || typeof entry.domainName !== 'string') return [];
  let name: string;
  try {
    name = normalizeDomain(entry.domainName);
  } catch {
    return [];
  }
  const statuses = 'statuses' in entry && Array.isArray(entry.statuses) ? entry.statuses : [];
  if (!statuses.length || statuses.some(s => typeof s !== 'string')) {
    return [result(name, 'failed', 'registry', 'Missing status list.')];
  }
  const has = (status: string) => statuses.includes(status);
  if (has('AVAILABLE')) {
    if (!statuses.every(s => s === 'AVAILABLE' || s === 'PREMIUM')) {
      return [result(name, 'unknown', 'registry', 'Conflicting or conditional registry statuses.')];
    }
    return [result(name, has('PREMIUM') ? 'premium' : 'available', 'registry', 'Registry validation reports available.')];
  }
  if (has('REGISTERED')) return [result(name, 'registered', 'registry', 'Existing registration.')];
  if (has('BLOCKED') || has('BLOCKED_OVERRIDE') || has('BUNDLE')) {
    return [result(name, 'restricted', 'registry', 'Registry restrictions apply.')];
  }
  if (has('INVALID')) return [result(name, 'unsupported', 'registry', 'Invalid under registry rules.')];
  return [result(name, 'unknown', 'registry', has('PREMIUM') ? 'Premium flag only.' : 'No conclusive status.')];
}

// A queried .nz label produces every possible additional level in one response.
// Send each label only once so .nz and .co.nz in the same batch cannot collide.
async function levels(domains: string[]) {
  const params = new URLSearchParams();
  const labels = new Set<string>();
  for (const domain of domains) {
    const { sld } = splitDomain(domain);
    if (!labels.has(sld)) params.append('domains', domain);
    labels.add(sld);
  }
  const data: unknown = await json(`${api}/domains/validate?${params}`);
  if (!Array.isArray(data)) throw new Error('Invalid registry validation response.');
  return data.flatMap(group => Array.isArray(group?.results) ? group.results.flatMap(decode) as CheckResult[] : []);
}

export const internetnz = defineProvider({
  id: 'internetnz', name: 'InternetNZ .nz', upstream: 'internetnz',
  credentials: [], batchSize: 5,
  notes: ['For authorized IRS API users. Five names per call locally. Drop list covers the next 02:00 UTC session.'],
  async check(domains) {
    const supported = domains.filter(domain => domain.endsWith('.nz'));
    const outside = domains.filter(domain => !domain.endsWith('.nz'))
      .map(domain => result(domain, 'unsupported', 'registry', 'Requires .nz.'));
    if (!supported.length) return outside;
    const matches = (await levels(supported)).filter(item => supported.includes(item.domain));
    return [...outside, ...matches];
  },
  async suggest(query, tlds, limit) {
    if (!tlds.some(inNZ) || !/^[\p{L}\p{N} -]+$/u.test(query)) return [];
    const seed = normalizeDomain(`${query.replace(/ +/g, '')}.nz`);
    const { sld } = splitDomain(seed);
    return (await levels([seed]))
      .filter(item => ['available', 'premium'].includes(item.status))
      .map(item => item.domain)
      .filter(domain => {
        const candidate = splitDomain(domain);
        return inNZ(candidate.tld) && candidate.sld === sld && tlds.includes(candidate.tld);
      })
      .slice(0, limit);
  },
  async resale(query, tlds, limit) {
    if (tlds.length && !tlds.some(inNZ)) return [];
    const session = new Date();
    if (session.getUTCHours() >= 2) session.setUTCDate(session.getUTCDate() + 1);
    session.setUTCHours(2, 0, 0, 0);
    const datetime = session.toISOString().slice(0, 10).replaceAll('-', '/') + ' 02:00:00';
    const data = await json(`${api}/tbr/session?datetime=${encodeURIComponent(datetime)}`);
    if (Date.parse(data?.releaseDate) !== session.getTime() || !Array.isArray(data.domainNames)) {
      throw new Error('Invalid or stale drop list.');
    }
    const listings = [];
    for (const name of data.domainNames) {
      if (typeof name !== 'string' || !name.toLowerCase().includes(query.toLowerCase())) continue;
      try {
        const domain = normalizeDomain(name);
        if (!domain.endsWith('.nz') || (tlds.length && !tlds.includes(splitDomain(domain).tld))) continue;
        listings.push({ domain, kind: 'expiring', endsAt: session.toISOString() });
      } catch {
        continue;
      }
      if (listings.length === limit) break;
    }
    return listings;
  },
});

export const dotkiwi = defineProvider({
  id: 'dotkiwi', name: 'Dot Kiwi', upstream: 'internetnz', credentials: [], batchSize: 1,
  notes: ['For authorized .kiwi registry platform users.'],
  async check([domain]) {
    if (!domain.endsWith('.kiwi')) return [result(domain, 'unsupported', 'registry', 'Requires .kiwi.')];
    return decode(await json(`https://api.kiwi.fury.ca/api/domain/validate?domain=${encodeURIComponent(domain)}`));
  },
});
