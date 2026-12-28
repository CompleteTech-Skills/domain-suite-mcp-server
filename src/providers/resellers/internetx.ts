import { json } from '../../http.js';
import { defineProvider, result, type CheckResult } from '../base.js';
import { basic, post } from './common.js';

interface Envelope {
  domain: string;
  source: string;
  services?: { whois?: { status: string; data?: { status: string } } };
}

async function studio(searchToken: string, sources: Record<string, object>): Promise<Envelope[]> {
  const headers = {
    ...basic(process.env.AUTODNS_USER!, process.env.AUTODNS_PASSWORD!),
    'X-Domainrobot-Context': process.env.AUTODNS_CONTEXT || '4',
  };
  const response = await json('https://api.autodns.com/v1/domainstudio', post({ searchToken, sources }, headers));
  if (response?.status?.type !== 'SUCCESS' || !Array.isArray(response.data)) throw new Error('DomainStudio error');
  return response.data.filter((row: Envelope) => typeof row?.domain === 'string');
}

export const internetx = defineProvider({
  id: 'internetx', name: 'InterNetX AutoDNS', upstream: 'internetx',
  credentials: ['AUTODNS_USER', 'AUTODNS_PASSWORD'], optional: ['AUTODNS_CONTEXT'],
  batchSize: 10, bulk: false, metered: true,
  notes: ['DomainStudio WHOIS is indirect evidence. No automated inventory scanning.'],
  async check(domains) {
    const rows = await studio(domains[0], { custom: { domains, services: ['WHOIS'], onlyAvailable: false } });
    return rows.filter(row => row.source === 'CUSTOM').map((row): CheckResult => {
      const whois = row.services?.whois;
      if (whois?.status !== 'SUCCESS') return result(row.domain, 'failed', 'whois', 'WHOIS failed');
      switch (whois.data?.status) {
        case 'ASSIGNED': return result(row.domain, 'registered', 'whois', 'WHOIS reports assigned');
        case 'RESERVED': return result(row.domain, 'reserved', 'whois', 'WHOIS reports reserved');
        case 'PREMIUM_CLAIM':
        case 'CLAIM': return result(row.domain, 'restricted', 'whois', 'Claim reported');
        case 'FREE': return result(row.domain, 'unknown', 'whois', 'WHOIS free is inconclusive');
        case 'PREMIUM': return result(row.domain, 'unknown', 'whois', 'Premium status requires a registry check');
        case 'OFFER':
        case 'MARKET': return result(row.domain, 'unknown', 'indexed', 'Marketplace listing');
        default: return result(row.domain, 'failed', 'whois', 'Unknown or failed DomainStudio status');
      }
    });
  },
  async suggest(query, tlds, limit) {
    const rows = await studio(query, { suggestion: { tlds, max: limit, useIdn: true } });
    return rows.filter(row => row.source === 'SUGGESTION').map(row => row.domain);
  },
  async resale(query, tlds, limit) {
    const rows = await studio(query, { market: { topTlds: tlds, max: limit } });
    return rows.filter(row => row.source === 'MARKET').map(row => ({ domain: row.domain, kind: 'aftermarket' }));
  },
});
