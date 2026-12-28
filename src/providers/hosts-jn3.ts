import { normalizeDomain } from '../domain-utils.js';
import { json } from '../http.js';
import { defineProvider, result, type SearchProvider } from './base.js';
import { adapter } from './epp.js';

// NRS resellers sign a separate contract and use their own certificate and
// allocation. Keep this account isolated from direct Dragon registrar access.
const nrs = defineProvider({
  ...adapter({
    id: 'nominet-nrs', name: 'Nominet Registrar Services', upstream: 'nominet',
    zones: ['wales', 'cymru'], host: '{zone}.epp.nominet.uk', mtls: true, price: 'fees',
  }),
  bulk: false,
  notes: ['Authorized NRS reseller accounts only. Check customer registration requests, no inventory screening.'],
});

const vnwho = defineProvider({
  id: 'vnwho', name: 'VNWHO', upstream: 'vnwho', credentials: [], batchSize: 1,
  explicitOnly: true, bulk: false,
  notes: ['Anonymous WHOIS-based hint. Confirm service status before enabling. No partner credentials sent.'],
  rateLimits: [{ units: 'requests', limit: 10, windowMs: 60_000 }],
  async check([domain]) {
    const url = new URL('https://api.vnwho.com/api/v1/domain/check');
    url.searchParams.set('domain', domain);
    const data = await json(url);
    if (typeof data?.available !== 'boolean' || typeof data.premium !== 'boolean' ||
        data.error || data.success === false ||
        (data.domain !== undefined && normalizeDomain(data.domain) !== domain)) {
      return [result(domain, 'failed', 'whois', 'Invalid VNWHO availability response')];
    }
    // Multiple WHOIS backends and unknown cache age. Preserve the indication
    // without issuing a registration confirmation or a price.
    const status = data.available ? (data.premium ? 'premium' : 'available') : 'unavailable';
    return [result(domain, status, 'whois', 'VNWHO indication only. Cache age unknown.')];
  },
});

export const providers: SearchProvider[] = [nrs, vnwho];
