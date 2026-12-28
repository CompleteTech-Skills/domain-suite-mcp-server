import { createHash, createHmac } from 'node:crypto';
import { normalizeDomain } from '../../domain-utils.js';
import { z } from 'zod';
import { json } from '../../http.js';
import { defineProvider, money, result } from '../base.js';

const host = 'domain-openapi.volcengineapi.com';
const action = 'CheckFee';
const version = '2022-12-12';

// Volcengine OpenAPI request signing for this fixed GET action. Domain is
// already an ASCII registrable name. Query keys are in ASCII sort order.
async function checkFee(domain: string) {
  const date = new Date().toISOString().replace(/[-:]|\.\d{3}/g, '');
  const day = date.slice(0, 8);
  const query = new URLSearchParams({ Action: action, Version: version, domain }).toString();
  const signed = 'host;x-date';
  const sha = (input: string) => createHash('sha256').update(input).digest('hex');
  const canonical = ['GET', '/', query, 'host:' + host + '\nx-date:' + date + '\n', signed, sha('')].join('\n');
  const parts = [day, 'cn-beijing', 'domain_openapi', 'request'];
  const scope = parts.join('/');
  const message = ['HMAC-SHA256', date, scope, sha(canonical)].join('\n');
  const key = parts.reduce<Buffer>((key, item) => createHmac('sha256', key).update(item).digest(),
    Buffer.from(process.env.VOLCENGINE_SECRET_ACCESS_KEY!));
  const signature = createHmac('sha256', key).update(message).digest('hex');
  const credential = process.env.VOLCENGINE_ACCESS_KEY_ID + '/' + scope;
  const payload = await json('https://' + host + '/?' + query, { headers: {
    'X-Date': date,
    Authorization: `HMAC-SHA256 Credential=${credential}, SignedHeaders=${signed}, Signature=${signature}`,
  } });
  if (payload?.ResponseMetadata?.Action !== action || payload.ResponseMetadata.Version !== version ||
      payload.ResponseMetadata.Error || payload.Error) throw new Error('Volcengine request failed');
  return z.object({
    domain: z.string(), status: z.enum(['0', '1', '2', '3']), is_limit_domain: z.boolean(),
    price_type: z.enum(['0', '1', '2']), new_price: z.unknown(), renew_price: z.unknown(),
  }).parse(payload.Result);
}

export const volcengine = defineProvider({
  id: 'volcengine', name: 'Volcengine Domains', upstream: 'volcengine',
  credentials: ['VOLCENGINE_ACCESS_KEY_ID', 'VOLCENGINE_SECRET_ACCESS_KEY'], batchSize: 1, quotes: true,
  rateLimits: [{ units: 'requests', windowMs: 1000, limit: 100 }],
  async check([domain]) {
    const row = await checkFee(domain);
    const name = row.domain;
    if (row.status === '3') return [result(name, 'unsupported', 'registrar', 'Unsupported suffix')];
    if (row.status === '2') return [result(name, 'failed', 'registrar', 'CheckFee timed out')];
    if (row.price_type === '2') return [result(name, 'unavailable', 'registrar', 'Fixed-price sale, not a new registration')];
    if (row.status === '0') return [result(name, 'unavailable', 'registrar', 'Unavailable for registration')];
    if (row.is_limit_domain) return [result(name, 'restricted', 'registrar', 'Name may fail naming review')];
    const premium = row.price_type === '1';
    const first = money(row.new_price);
    return [result(name, premium ? 'premium' : 'available', 'registrar', 'CheckFee. Registry freshness unspecified.',
      first !== undefined ? { currency: 'CNY', premium, registrationCost: first, renewalCost: money(row.renew_price) } : undefined)];
  },
  async resale(query) {
    const domain = normalizeDomain(query);
    const row = await checkFee(domain);
    if (normalizeDomain(row.domain) !== domain) throw new Error('Mismatched Volcengine result');
    if (row.price_type !== '2' || row.status !== '1') return [];
    return [{ domain: row.domain, kind: 'fixed-price' }];
  },
});
