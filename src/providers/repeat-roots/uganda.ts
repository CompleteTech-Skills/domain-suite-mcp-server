import https from 'node:https';
import { z } from 'zod';
import { normalizeDomain } from '../../domain-utils.js';
import { ProviderError, spendRequest } from '../../http.js';
import { defineProvider, result, type CheckResult } from '../base.js';

const endpoint = 'https://new.registry.co.ug/api/v2/domains/check-availability';
const response = z.object({ status: z.literal('success'), data: z.array(z.unknown()) });
const row = z.object({ domain: z.string(), available: z.unknown() });
let blockedUntil = 0;

// The v2 check documents GET and a JSON request object. fetch prohibits GET
// bodies, so send the object via HTTPS without following redirects or retrying.
function getAvailability(domains: string[]): Promise<unknown> {
  if (Date.now() < blockedUntil) {
    throw new ProviderError('Provider cooling down', 429, Math.ceil((blockedUntil - Date.now()) / 1000));
  }
  spendRequest();
  const payload = JSON.stringify({ domains: domains.map(name => ({ name })) });
  return new Promise((resolve, reject) => {
    const fail = () => reject(new ProviderError('Registry transport or response error'));
    const req = https.request(endpoint, {
      method: 'GET', signal: AbortSignal.timeout(7000),
      headers: {
        Accept: 'application/json', 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload),
        'Cache-Control': 'no-store',
      },
    }, res => {
      res.once('error', fail);
      if (res.statusCode !== 200) {
        const header = res.headers['retry-after'] ?? '';
        const seconds = /^\d+$/.test(header) ? Number(header) : Math.ceil((Date.parse(header) - Date.now()) / 1000);
        const delay = Number.isFinite(seconds) ? Math.max(0, seconds) : res.statusCode === 429 ? 60 : undefined;
        if (delay) blockedUntil = Math.max(blockedUntil, Date.now() + delay * 1000);
        reject(new ProviderError('Registry returned HTTP error', res.statusCode, delay));
        res.destroy();
        return;
      }
      let body = '';
      res.setEncoding('utf8');
      res.on('data', chunk => {
        body += chunk;
        if (body.length > 65536) {
          res.destroy();
          fail();
        }
      });
      res.once('end', () => {
        try { resolve(JSON.parse(body)); } catch { fail(); }
      });
    });
    req.once('error', fail);
    req.end(payload);
  });
}

export const uganda = defineProvider({
  id: 'registry-ug', name: 'Uganda Online .UG Registry', upstream: 'registry-ug',
  batchSize: 2, bulk: true, credentials: [], metered: true, concurrency: 1,
  rateLimits: [{ units: 'requests', limit: 6, windowMs: 60_000 }],
  notes: [
    'Authorized .ug registrar use only. Confirm quota and fees before enabling.',
    'Check does not require credentials. Requires GET with JSON request support.',
  ],
  async check(domains) {
    const names = domains.filter(domain => domain.endsWith('.ug'));
    const results: CheckResult[] = domains.filter(domain => !domain.endsWith('.ug'))
      .map(domain => result(domain, 'unsupported', 'registry', 'Only .ug domains are supported'));
    if (!names.length) return results;
    const { data } = response.parse(await getAvailability(names));
    for (const raw of data) {
      const parsed = row.safeParse(raw);
      if (!parsed.success) continue;
      let domain;
      try { domain = normalizeDomain(parsed.data.domain); } catch { continue; }
      if (!names.includes(domain)) continue;
      const { available } = parsed.data;
      results.push(result(domain, available === 1 ? 'available' : available === 0 ? 'unavailable' : 'failed',
        'registry', 'Uganda Online registry availability check'));
    }
    return results;
  },
});
