import https from 'node:https';
import { z } from 'zod';
import { splitDomain } from '../../domain-utils.js';
import { ProviderError, spendRequest } from '../../http.js';
import { defineProvider, money, result } from '../base.js';

const endpoint = 'https://api.planethoster.net/v4/domain/availability';
const reply = z.object({
  available: z.boolean(), is_premium: z.boolean().optional(), premium_register_price: z.unknown(),
  premium_renew_price: z.unknown(),
});
let blockedUntil = 0;

// The published v4 GET requires a JSON request body, which fetch forbids.
// node:https sends the exact wire shape without redirects or automatic retries.
function getAvailability(domain: string): Promise<unknown> {
  if (Date.now() < blockedUntil) {
    throw new ProviderError('Provider cooling down', 429, Math.ceil((blockedUntil - Date.now()) / 1000));
  }
  spendRequest();
  const body = JSON.stringify(splitDomain(domain));
  return new Promise((resolve, reject) => {
    const error = () => reject(new ProviderError('PlanetHoster transport failure'));
    const request = https.request(endpoint, {
      method: 'GET', signal: AbortSignal.timeout(7000), headers: {
        'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body),
        'X-API-USER': process.env.PLANETHOSTER_API_USER!, 'X-API-KEY': process.env.PLANETHOSTER_API_KEY!,
      },
    }, response => {
      response.on('error', error);
      if (response.statusCode !== 200) {
        const hint = response.headers['retry-after'];
        const seconds = hint && /^\d+$/.test(hint) ? Number(hint) : Math.ceil((Date.parse(hint ?? '') - Date.now()) / 1000);
        const delay = Number.isFinite(seconds) ? Math.max(0, seconds) : response.statusCode === 429 ? 60 : undefined;
        if (delay) blockedUntil = Date.now() + delay * 1000;
        response.destroy();
        reject(new ProviderError('PlanetHoster HTTP error', response.statusCode, delay));
        return;
      }
      let payload = '';
      response.setEncoding('utf8');
      response.on('data', part => {
        payload += part;
        if (payload.length > 65536) {
          response.destroy();
          error();
        }
      });
      response.on('end', () => {
        try { resolve(JSON.parse(payload)); } catch { error(); }
      });
    });
    request.on('error', error);
    request.end(body);
  });
}

export const planet = defineProvider({
  id: 'planethoster', name: 'PlanetHoster', upstream: 'planethoster',
  credentials: ['PLANETHOSTER_API_USER', 'PLANETHOSTER_API_KEY'],
  batchSize: 1, quotes: true, concurrency: 1,
  notes: ['The v4 domain availability contract requires support for GET requests with a JSON body.'],
  async check([domain]) {
    const row = reply.parse(await getAvailability(domain));
    const premium = row.is_premium === true;
    const cost = money(row.premium_register_price);
    return [result(domain, row.available ? (premium ? 'premium' : 'available') : 'unavailable',
      'registrar', 'PlanetHoster availability. Registry freshness not specified.',
      row.available && premium && cost !== undefined ? {
        currency: 'USD', premium, registrationCost: cost, renewalCost: money(row.premium_renew_price),
        note: 'One-year premium amounts. Minimum registration term not reported.',
      } : undefined)];
  },
});
