import { normalizeDomain, splitDomain } from '../../domain-utils.js';
import { json, reportPartial } from '../../http.js';
import type { Listing } from '../../types.js';
import { defineProvider, money } from '../base.js';

// RFC 10023 §§2–4. A valid version tag is the signal. Never follow or
// reproduce seller-supplied URLs, codes, contact details or free text.
function indication(text: unknown): string | null {
  if (typeof text !== 'string') return null;
  const value = text.startsWith('"') && text.endsWith('"') ? text.slice(1, -1) : text;
  if (!value.startsWith('v=FORSALE1;') || value.includes('"') || Buffer.byteLength(value) > 255) return null;
  return value;
}

export const dnsForSale = defineProvider({
  id: 'dns-for-sale',
  name: 'DNS for-sale notice (RFC 10023)',
  upstream: 'cloudflare-dns',
  credentials: [],
  batchSize: 1,
  notes: ['Enter a complete domain. The query goes to Cloudflare DNS over HTTPS.',
    'A DNS notice can indicate sale or lease. Verify any indicative asking price with the seller.'],
  async resale(query, tlds, limit) {
    let domain;
    try { domain = normalizeDomain(query); } catch {
      reportPartial('DNS sale notices require an exact domain.');
      return [];
    }
    const name = '_for-sale.' + domain;
    if (domain.endsWith('.arpa') || name.length > 253 || tlds.length && !tlds.includes(splitDomain(domain).tld)) return [];
    const payload = await json('https://cloudflare-dns.com/dns-query?' + new URLSearchParams({ name, type: 'TXT' }),
      { headers: { Accept: 'application/dns-json' } });
    if (payload?.Status === 3) return [];
    if (payload?.Status !== 0 || payload.TC || payload.CD || !Array.isArray(payload.Answer ?? [])) {
      throw new Error('DNS sale lookup failed.');
    }
    const offers = new Map<string, Listing>();
    let advertised = false;
    for (const rr of payload.Answer ?? []) {
      if (rr?.type !== 16 || typeof rr.name !== 'string' || rr.name.toLowerCase().replace(/\.$/, '') !== name) continue;
      const record = indication(rr.data);
      if (!record) continue;
      advertised = true;
      const match = /^v=FORSALE1;fval=([A-Z]+)(\d+(?:\.\d+)?)$/.exec(record);
      if (!match) continue;
      const [, currency, amount] = match;
      const price = money(amount);
      if (price == null || amount.replace(/^0+|\./g, '').length > 15) continue;
      offers.set(record, { domain, kind: 'indicative_asking_price', price, currency });
      if (offers.size >= limit) break;
    }
    if (!offers.size && advertised) return [{ domain, kind: 'advertised_for_sale_or_lease' }];
    return [...offers.values()];
  },
});
