import { z } from 'zod';
import { TtlCache } from '../cache.js';
import { normalizeDomain, splitDomain } from '../domain-utils.js';
import { json, ProviderError, reportPartial, request } from '../http.js';
import { initialTotal, readPayload, standardRegistration } from './legacy/common.js';
import type { PriceQuote } from '../types.js';
import { defineProvider, money, result, type CheckResult } from './base.js';

function endpoint(path: string) {
  const id = process.env.CLOUDFLARE_ACCOUNT_ID!.trim();
  if (!/^[a-z0-9_-]{1,32}$/i.test(id)) throw new Error('Invalid account ID.');
  return `https://api.cloudflare.com/client/v4/accounts/${id}/registrar/${path}`;
}

function headers() {
  return { Authorization: `Bearer ${process.env.CLOUDFLARE_API_TOKEN!.trim()}`, 'Content-Type': 'application/json' };
}

const Domain = z.object({
  name: z.string(),
  registrable: z.boolean(),
  reason: z.string().optional(),
  tier: z.enum(['standard', 'premium']).optional(),
  pricing: z.object({
    currency: z.string().optional(),
    registration_cost: z.unknown(),
    renewal_cost: z.unknown(),
  }).nullish(),
});

async function readDomains(path: string, body?: object) {
  const payload = await json(endpoint(path), {
    headers: headers(),
    ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
  });
  if (payload?.success !== true || !Array.isArray(payload.result?.domains)) {
    throw new Error('Cloudflare did not return domain results.');
  }
  return payload.result.domains as unknown[];
}

// The Create Registration examples specify these terms. For other TLDs only
// accept an explicit lower bound from the extension's JSON Schema.
const documentedYears = new Map([['com', 1], ['io', 1], ['uk', 1], ['ca', 1], ['us', 1], ['ai', 2]]);
const termLookups = new TtlCache<number | undefined>(0);

async function minimumYears(tld: string) {
  return termLookups.getOrLoad(tld, async () => {
    const payload = await json(endpoint(`extensions/${tld}`), {
      headers: headers(), signal: AbortSignal.timeout(1500),
    });
    const years = payload?.result?.registration_schema?.properties?.years?.minimum;
    if (payload?.success && payload.result?.metadata?.tld === tld &&
        Number.isInteger(years) && years >= 1 && years <= 10) return years as number;
  }).catch(() => undefined); // Keep a positive check even when term metadata is unavailable.
}

function negative(domain: string, reason?: string) {
  switch (reason) {
    case 'domain_unavailable':
      return result(domain, 'unavailable', 'registry', 'The domain is unavailable. The registry reason is unknown.');
    case 'extension_disallows_registration':
      return result(domain, 'restricted', 'registry', 'New registrations are frozen for this extension.');
    case 'extension_not_supported':
    case 'extension_not_supported_via_api':
      return result(domain, 'unsupported', 'registrar', 'Unsupported extension in Cloudflare Registrar API.');
    case 'domain_premium':
      return result(domain, 'unsupported', 'registrar', 'Premium tier. Cloudflare API cannot register this name.');
    default:
      return result(domain, 'unknown', 'registrar', 'Cloudflare could not confirm eligibility.');
  }
}

function canRegister(quote: PriceQuote) {
  return standardRegistration(quote, 'cloudflare');
}

export const cloudflare = defineProvider({
  id: 'cloudflare',
  name: 'Cloudflare Registrar',
  upstream: 'cloudflare',
  credentials: ['CLOUDFLARE_ACCOUNT_ID', 'CLOUDFLARE_API_TOKEN'],
  rateLimits: [{ units: 'requests', limit: 1200, windowMs: 300_000 }],
  batchSize: 20,
  quotes: true,
  notes: ['Registrar Domains Read is sufficient for search. Cached suggestions require a fresh registry check.',
    'Standard registrations require write permission, a billing profile and a default registrant contact.'],
  async suggest(query, tlds, limit) {
    if (query.length > 100) throw new ProviderError('Cloudflare search supports at most 100 characters.');
    const params = new URLSearchParams({ q: query, limit: String(Math.min(limit, 50)) });
    for (const tld of tlds) params.append('extensions', tld);
    const rows = await readDomains(`domain-search?${params}`);
    return rows.flatMap(row => {
      const parsed = Domain.safeParse(row);
      return parsed.success && parsed.data.registrable ? [parsed.data.name] : [];
    });
  },
  async check(domains) {
    const rows = await readDomains('domain-check', { domains });
    const checks: CheckResult[] = [];
    for (const row of rows) {
      const parsed = Domain.safeParse(row);
      if (!parsed.success) continue;
      const { name, registrable, tier, pricing, reason } = parsed.data;
      let domain: string;
      try { domain = normalizeDomain(name); } catch { continue; }
      if (!domains.includes(domain)) continue;
      if (!registrable) {
        checks.push(negative(domain, reason));
      } else if (reason) {
        checks.push(result(domain, 'failed', 'registry', 'Contradictory domain-check fields.'));
      } else {
        checks.push(result(domain, tier === 'premium' ? 'premium' : 'available', 'registry',
          'Real-time Cloudflare registry check.', pricing ? {
            currency: pricing.currency || 'UNKNOWN',
            registrationCost: money(pricing.registration_cost),
            renewalCost: money(pricing.renewal_cost),
            premium: tier == null ? undefined : tier === 'premium',
          } : undefined));
      }
    }
    // Reserve budget for checks in other batches. Optional term metadata
    // shouldn't fan out into a request for every result.
    const terms = new Map<string, number | undefined>();
    for (const { domain, quote } of checks) {
      if (quote?.registrationCost == null) continue;
      const { tld } = splitDomain(domain);
      if (!documentedYears.has(tld) && !terms.has(tld) && terms.size < 3) {
        terms.set(tld, await minimumYears(tld));
      }
      quote.minimumRegistrationYears = documentedYears.get(tld) ?? terms.get(tld);
      if (!quote.minimumRegistrationYears) reportPartial('Registration term unavailable for some Cloudflare quotes.');
      quote.totalInitialCost = initialTotal(quote.registrationCost, quote.minimumRegistrationYears, quote.renewalCost);
    }
    return checks;
  },
  canRegister,
  async register(domain, quote, mode) {
    if (mode !== 'live' || !canRegister(quote)) throw new Error('Unsupported Cloudflare registration.');
    // Create has no price parameter. The manager rechecks the exact bound quote immediately before this call.
    const years = quote.minimumRegistrationYears;
    const response = await request(endpoint('registrations'), {
      method: 'POST', headers: headers(), body: JSON.stringify({ domain_name: domain, years, auto_renew: false }),
    }, [], { retry: false });
    const payload = await readPayload(response);
    const workflow = payload?.result;
    const success = payload?.success === true && workflow?.state === 'succeeded' && workflow.completed === true;
    return {
      registrar: 'cloudflare', mode, liveAttempted: true, success,
      requestSummary: { domain, registrar: 'cloudflare', purchaseMode: mode, years, currency: quote.currency, amount: quote.totalInitialCost },
      response: { note: success ? 'Registration completed.' : 'Check workflow status in Cloudflare before taking any further action.' },
    };
  },
});
