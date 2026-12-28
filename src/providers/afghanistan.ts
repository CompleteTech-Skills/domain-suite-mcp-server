import { createHash, createHmac, randomBytes } from 'node:crypto';
import { splitDomain } from '../domain-utils.js';
import { readText, request } from '../http.js';
import { defineProvider, money, result, type SearchProvider } from './base.js';

const suffixes = new Set(['af', 'com.af', 'net.af', 'org.af', 'edu.af', 'gov.af']);

export const providers: SearchProvider[] = [defineProvider({
  id: 'domain-af', name: 'Domain.af', upstream: 'nic.af',
  credentials: ['DOMAINAF_KEY', 'DOMAINAF_SECRET'], batchSize: 1, bulk: true, quotes: true,
  rateLimits: [{ units: 'requests', limit: 60, windowMs: 60_000 }],
  notes: ['Reseller API with domains.read scope. Sandbox keys produce simulated results only.'],
  async check([domain]) {
    const { tld } = splitDomain(domain);
    if (!suffixes.has(tld)) return [result(domain, 'unsupported', 'registrar', 'Outside the .af catalog')];

    const key = process.env.DOMAINAF_KEY!;
    const sandbox = key.startsWith('daf_test_');
    const path = sandbox ? '/api/sandbox/v1/domains/check' : '/api/v1/domains/check';
    const body = JSON.stringify({ domain, years: 1 });
    const timestamp = String(Math.floor(Date.now() / 1000));
    const nonce = randomBytes(16).toString('hex');
    const digest = createHash('sha256').update(body).digest('hex');
    const signature = createHmac('sha256', process.env.DOMAINAF_SECRET!)
      .update(['POST', path, '', timestamp, nonce, digest].join('\n')).digest('hex');
    // Nonces are single-use. Never replay a signed request on a transient error.
    const response = await request('https://www.domain.af' + path, {
      method: 'POST', body, headers: {
        'content-type': 'application/json', accept: 'application/json',
        'X-DomainAf-Key': key, 'X-DomainAf-Timestamp': timestamp,
        'X-DomainAf-Nonce': nonce, 'X-DomainAf-Signature': signature,
      },
    }, [], { retry: false });

    const payload = JSON.parse(await readText(response));
    const row = payload?.data;
    if (payload?.success !== true || typeof row?.domain !== 'string' || typeof row.available !== 'boolean') {
      return [result(domain, 'failed', 'registrar', 'Invalid Domain.af check response')];
    }
    if (sandbox || payload.sandbox || response.headers.get('X-DomainAf-Sandbox') === 'true') {
      return [result(row.domain, 'unknown', 'registrar', 'Domain.af sandbox simulation only')];
    }
    // The developer overview omits status. The detailed reference includes both fields.
    const status = row.status ?? (row.available ? 'available' : 'unavailable');
    if (!row.available && (status === 'registered' || status === 'reserved' || status === 'unavailable')) {
      return [result(row.domain, status, 'registry', 'Domain.af live check')];
    }
    if (!row.available || (status !== 'available' && status !== 'premium')) {
      return [result(row.domain, 'unknown', 'registrar', 'Ambiguous Domain.af status')];
    }
    if (tld === 'edu.af' || tld === 'gov.af') {
      return [result(row.domain, 'restricted', 'registrar', 'Institutional proof or government approval required')];
    }
    const price = money(row.pricing?.amount);
    const currency = row.pricing?.currency;
    return [result(row.domain, status, 'registry', 'Domain.af live check', price === undefined ? undefined : {
      currency: typeof currency === 'string' && /^[A-Za-z]{3}$/.test(currency) ? currency : 'UNKNOWN',
      registrationCost: price, minimumRegistrationYears: 1, premium: status === 'premium' || undefined,
      note: 'Domain.af reseller price',
    })];
  },
})];
