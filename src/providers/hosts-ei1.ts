import { z } from 'zod';
import { json } from '../http.js';
import { defineProvider, result, type CheckResult, type SearchProvider } from './base.js';

// Brandsight's corporate API is separate from the retail GoDaddy v3 PAT.
// https://developer.brandsight.com/ (1.0.0) available and availableBulk.
const endpoint = 'https://api.godaddy.com/v2/domains/available';
const identity = z.object({ domain: z.string().min(1).max(255) });
const availability = identity.extend({
  available: z.boolean(),
  definitive: z.boolean(),
  reason: z.string().optional(),
  registryPremiumPricing: z.boolean().optional(),
  rightsDomain: z.string().optional(),
});
const rate = z.object({
  currency: z.string().regex(/^[A-Z]{3}$/),
  price: z.number().int().nonnegative().safe(),
  period: z.number().int().min(1).max(10),
});

function failedRow(raw: unknown): CheckResult[] {
  const parsed = identity.safeParse(raw);
  return parsed.success ? [result(parsed.data.domain, 'failed', 'registrar', 'Invalid or rejected Brandsight result.')] : [];
}

function parseRow(raw: unknown): CheckResult[] {
  const parsed = availability.safeParse(raw);
  if (!parsed.success) return failedRow(raw);
  const { domain, available, definitive, reason, registryPremiumPricing, rightsDomain } = parsed.data;
  if (!definitive) return [result(domain, 'unknown', 'indexed', 'No definitive registry response.')];
  if (available && reason) return [result(domain, 'failed', 'registry', 'Inconsistent registration response.')];
  if (rightsDomain || reason === 'RESTRICTED') {
    return [result(domain, 'restricted', 'registry', 'Registration eligibility restrictions apply.')];
  }
  if (!available) {
    if (reason === 'UNSUPPORTED_PREMIUM') {
      return [result(domain, 'unsupported', 'registry', 'Account cannot register this premium name.')];
    }
    return [result(domain, reason === 'OWNED' ? 'registered' : 'unavailable', 'registry',
      'Registry did not offer the name for registration.')];
  }
  const parsedRate = rate.safeParse(raw);
  const amount = parsedRate.success ? parsedRate.data.price / 1_000_000 : undefined;
  return [result(domain, registryPremiumPricing ? 'premium' : 'available', 'registry',
    'Definitive Brandsight registry check.', parsedRate.success ? {
      currency: parsedRate.data.currency, totalInitialCost: amount,
      registrationCost: parsedRate.data.period === 1 ? amount : undefined,
      minimumRegistrationYears: parsedRate.data.period, premium: registryPremiumPricing,
      feesIncluded: false, note: 'Domain rate excludes taxes and fees.',
    } : undefined)];
}

export const providers: SearchProvider[] = [defineProvider({
  id: 'brandsight', name: 'GoDaddy Corporate Domains (Brandsight)', upstream: 'godaddy',
  credentials: ['BRANDSIGHT_API_KEY', 'BRANDSIGHT_API_SECRET'],
  metered: true, batchSize: 500, quotes: true, requestsPerBatch: 1,
  rateLimits: [{ units: 'requests', limit: 60, windowMs: 60_000 }],
  notes: ['Requires a corporate read-only key pair. Check account limits and Classic Key eligibility.',
    'Rates exclude taxes and fees. Only definitive checks support registration availability.'],
  async check(domains) {
    const headers = {
      Authorization: 'sso-key ' + process.env.BRANDSIGHT_API_KEY + ':' + process.env.BRANDSIGHT_API_SECRET,
      Accept: 'application/json',
    };
    if (domains.length === 1) {
      const query = new URLSearchParams({ domain: domains[0], period: '1', type: 'REGISTRATION', optimizeFor: 'ACCURACY' });
      return parseRow(await json(endpoint + '?' + query, { headers }));
    }
    // Follow the published array requestBody schema. Do not probe alternative
    // payloads if an account rejects it. HTTP 203 may contain per-name errors.
    const data = await json(endpoint + '?optimizeFor=ACCURACY', {
      method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(domains),
    });
    const { domains: rows, errors } = z.object({
      domains: z.array(z.unknown()).max(500).default([]),
      errors: z.array(z.unknown()).max(500).default([]),
    }).parse(data);
    return [...rows.flatMap(parseRow), ...errors.flatMap(failedRow)];
  },
})];
