import { normalizeDomain, splitDomain } from '../domain-utils.js';
import { json, reportPartial } from '../http.js';
import { defineProvider, money, result, type CheckResult, type SearchProvider } from './base.js';
import { logicBoxes } from './resellers/logicboxes.js';

// SW Hosting's domain API publishes a v1 OpenAPI contract. SWPanel's v2026
// service is a different host and must never receive this account token.
const base = 'https://api.swhosting.com/v1/domains/';
const read = (path: string) => json(base + path, {
  headers: { Authorization: 'Bearer ' + process.env.SWHOSTING_TOKEN!, Accept: 'application/json' },
});

function collect(rows: unknown[], names: string[], error = false): CheckResult[] {
  const checks: CheckResult[] = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object' || !('domain' in row) || typeof row.domain !== 'string') continue;
    let domain: string;
    try { domain = normalizeDomain(row.domain); } catch { continue; }
    if (!names.includes(domain)) continue;
    if (error || !('available' in row) || typeof row.available !== 'boolean') {
      checks.push(result(domain, 'failed', 'registrar', 'Invalid or unsuccessful SW Hosting check'));
    } else {
      checks.push(result(domain, row.available ? 'available' : 'unavailable', 'registrar',
        'SW Hosting reports availability without a registry timestamp'));
    }
  }
  return checks;
}

const swHosting = defineProvider({
  id: 'swhosting', name: 'SW Hosting', upstream: 'swhosting',
  credentials: ['SWHOSTING_TOKEN'], batchSize: 4, requestsPerDomain: 1,
  concurrency: 1, rateLimits: [{ units: 'requests', limit: 12, windowMs: 60_000 }],
  notes: ['Reseller API v1. Request approval for higher volumes. Catalog billing periods are unspecified.'],
  async check(domains) {
    const groups = new Map<string, string[]>();
    for (const domain of domains) {
      const { sld } = splitDomain(domain);
      const names = groups.get(sld) ?? [];
      names.push(domain);
      groups.set(sld, names);
    }
    const checks: CheckResult[] = [];
    for (const [name, names] of groups) {
      try {
        if (names.length === 1) {
          checks.push(...collect([await read(names[0] + '/available')], names));
          continue;
        }
        const params = new URLSearchParams({ name });
        for (const domain of names) params.append('tlds', splitDomain(domain).tld);
        const data = await read('available?' + params);
        if (!Array.isArray(data?.domains)) throw new Error('Invalid SW Hosting batch');
        checks.push(...collect(data.domains, names));
        // The published example uses one error object, the schema an array.
        if (data.errors) checks.push(...collect([data.errors].flat(), names, true));
      } catch (error) {
        if (groups.size === 1) throw error;
        reportPartial('SW Hosting lookup group failed');
        for (const domain of names) checks.push(result(domain, 'failed', 'registrar', 'SW Hosting check failed'));
      }
    }
    return checks;
  },
  async estimate(tld) {
    const data = await read('prices/' + tld);
    const row = data?.[tld];
    if (!row || money(row.register_price) === undefined) return null;
    const promo = money(row.promo_register_price);
    return {
      currency: typeof row.currency === 'string' ? row.currency : 'UNKNOWN',
      reportedAmount: money(row.register_price), renewalTermCost: money(row.renew_price),
      transferCost: money(row.transfer_price),
      promotion: row.promotion === 'Y' ? 'Promotion available' +
        (promo === undefined ? '' : ' at ' + promo) + ', eligibility unknown' : undefined,
      note: 'Standard TLD price. Period unspecified. VIP and promotional rates are conditional.',
    };
  },
});

export const providers: SearchProvider[] = [
  {
    ...logicBoxes('signdomains', 'SignDomains', 'SIGNDOMAINS'),
    // The reseller agreement permits normal storefront inquiries only.
    bulk: false, concurrency: 1, rateLimits: [{ units: 'requests', limit: 12, windowMs: 60_000 }],
  },
  swHosting,
];
