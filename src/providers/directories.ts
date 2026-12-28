import { z } from 'zod';
import { json } from '../http.js';
import { defineProvider, money, result, type SearchProvider } from './base.js';
import { domhaul } from './directories/domhaul.js';
import { getNameDot } from './directories/getnamedot.js';
import { nameBeta } from './directories/namebeta.js';
import { nameStation } from './directories/namestation.js';
import { zoneProof } from './directories/zoneproof.js';
import { scopeweb } from './directories/scopeweb.js';
import { galon } from './directories/galon.js';
import { netApi } from './directories/netapi.js';
import { zonewright } from './directories/zonewright.js';

// Only search_domain. BorealHost's OpenAPI explicitly separates its CAD
// registration estimate from a quote obtained via a registration operation.
const borealHost = defineProvider({
  id: 'borealhost', name: 'BorealHost', upstream: 'borealhost',
  credentials: ['BOREALHOST_API_KEY'], estimates: true, batchSize: 1,
  rateLimits: [
    { units: 'requests', limit: 60, windowMs: 60_000 },
    { units: 'requests', limit: 10_000, windowMs: 86_400_000 },
  ],
  async check([domain]) {
    const url = new URL('https://borealhost.ai/api/v1/domains/search/');
    url.searchParams.set('domain', domain);
    const response = await json(url, {
      headers: { Authorization: 'Bearer ' + process.env.BOREALHOST_API_KEY },
    });
    const { data } = z.object({
      ok: z.literal(true), data: z.object({
        domain: z.string(), available: z.boolean(),
        registration_estimate_cad: z.unknown(), price_cad: z.unknown(),
      }),
    }).parse(response);
    const amount = money(data.registration_estimate_cad ?? data.price_cad);
    return [result(data.domain, data.available ? 'available' : 'unavailable', 'registrar',
      'BorealHost search result. Registry backing is unspecified.',
      data.available && amount !== undefined ? {
        currency: 'CAD', reportedAmount: amount, exact: false,
        note: 'Registration estimate without privacy. Billing term and checkout total unknown.',
      } : undefined)];
  },
});

export const providers: SearchProvider[] = [
  borealHost, domhaul, getNameDot, nameBeta, nameStation, zoneProof, scopeweb, galon, netApi, zonewright,
];
